package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type request struct {
	Command   string   `json:"command"`
	ID        string   `json:"id,omitempty"`
	Path      string   `json:"path,omitempty"`
	Files     []string `json:"files,omitempty"`
	Preload   uint32   `json:"preload,omitempty"`
	Rate      uint32   `json:"rate,omitempty"`
	Channels  uint8    `json:"channels,omitempty"`
	Overwrite bool     `json:"overwrite,omitempty"`
	Suffix    string   `json:"suffix,omitempty"`
}

type response struct {
	Target   target          `json:"target"`
	Firmware string          `json:"firmware,omitempty"`
	Status   audioStatus     `json:"status"`
	Download *downloadReport `json:"download,omitempty"`
	Error    string          `json:"error,omitempty"`
}

type daemon struct {
	target
	link
	firmware      string
	sampleRate    uint16
	channels      uint8
	mu            sync.Mutex
	streamActive  bool
	writing       bool
	playRequested bool
	stop          context.CancelFunc
}

var errDaemonBusy = errors.New("a MicBridge connection is already active or opening. Run micbridge disconnect to switch devices")
var errNoConnection = errors.New("no active connection. Run micbridge connect <bt|usb> [device ID]")

func stateDir() (string, error) {
	root, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	path := filepath.Join(root, "micbridge")
	return path, os.MkdirAll(path, 0700)
}

func runDaemon(ctx context.Context, selected target) error {
	lock, err := lockDaemon()
	if err != nil {
		return err
	}
	defer lock.Close()
	var l link
	if selected.Transport == usb {
		l, err = connectUSB(ctx, selected.ID, audioProfile{})
	} else {
		l, err = connectBLE(ctx, selected.ID)
	}
	if err != nil {
		return err
	}
	d := &daemon{target: selected, link: l}
	defer func() {
		if d.link != nil {
			if device, ok := d.link.(usbSession); ok {
				_ = device.releaseStreamLink()
			}
			d.link.close()
		}
	}()
	s, err := readStatus(l, selected.Transport)
	if err != nil {
		return err
	}
	var version [32]byte
	n, err := l.version(version[:])
	if err != nil {
		return fmt.Errorf("read firmware version: %w", err)
	}
	if n > len(version) {
		return fmt.Errorf("invalid firmware version length %d", n)
	}
	profile, err := readProfile(l)
	if err != nil {
		return fmt.Errorf("read microphone profile: %w", err)
	}
	d.channels = 1
	if profile.rate != 0 {
		s.SampleRate = profile.rate
		d.channels = profile.channels
	}
	d.firmware, d.sampleRate = string(version[:n]), s.SampleRate
	s.Channels = d.channels
	listener, err := listenDaemon()
	if err != nil {
		return fmt.Errorf("listen for MicBridge commands: %w", err)
	}
	defer listener.Close()
	childCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	if selected.Transport == usb {
		pulsed := make(chan struct{})
		go func() {
			defer close(pulsed)
			d.keepUSBConnection(childCtx)
		}()
		defer func() {
			cancel()
			<-pulsed
		}()
	}
	srv := &http.Server{ReadHeaderTimeout: 3 * time.Second, BaseContext: func(net.Listener) context.Context { return childCtx }}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req request
		out := response{Target: selected, Firmware: d.firmware}
		if r.Method != http.MethodPost || r.URL.Path != "/control" {
			http.NotFound(w, r)
			return
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&req); err != nil {
			out.Error = "invalid MicBridge command"
		} else if req.ID != "" && !strings.EqualFold(req.ID, selected.ID) {
			out.Error = fmt.Sprintf("selected device is %s %s", selected.Transport, selected.ID)
		} else if req.Command == "disconnect" {
			defer cancel()
		} else if req.Command == "download" {
			report, err := d.download(r.Context(), req)
			out.Download = &report
			if err != nil {
				out.Error = err.Error()
			}
		} else {
			s, err := d.handle(r.Context(), req)
			out.Status = s
			if err != nil {
				out.Error = err.Error()
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
	})
	if err := json.NewEncoder(os.Stdout).Encode(response{Target: selected, Firmware: d.firmware, Status: s}); err != nil {
		return err
	}
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-childCtx.Done()
		deadline, stop := context.WithTimeout(context.WithoutCancel(childCtx), 15*time.Second)
		defer stop()
		_ = srv.Shutdown(deadline)
	}()
	err = srv.Serve(listener)
	cancel()
	<-shutdownDone
	if !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func (d *daemon) keepUSBConnection(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			d.mu.Lock()
			if d.link != nil && !d.streamActive && !d.writing {
				var status [audioStatusSize]byte
				_, _ = d.link.status(status[:])
			}
			d.mu.Unlock()
		}
	}
}

func (d *daemon) handle(ctx context.Context, req request) (audioStatus, error) {
	if req.Command == "stream" {
		return d.stream(ctx, req.Path, req.Preload)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link == nil {
		return audioStatus{}, errNoConnection
	}
	if d.writing {
		return audioStatus{}, errDownloading
	}
	s, err := readStatus(d.link, d.Transport)
	s.SampleRate, s.Channels = d.sampleRate, d.channels
	if err != nil || req.Command == "status" {
		return s, err
	}
	var op byte
	switch req.Command {
	case "rename":
		return s, d.rename(req.Suffix)
	case "sample-rate":
		if !validSampleRate(req.Rate) {
			return s, errors.New("sample rate must be 16000, 24000, 32000, or 48000 Hz")
		}
		return d.setFormat(ctx, s, uint16(req.Rate), d.channels)
	case "channels":
		if req.Channels != 1 && req.Channels != 2 {
			return s, errors.New("channel count must be 1 or 2")
		}
		return d.setFormat(ctx, s, d.sampleRate, req.Channels)
	case "pause":
		if s.State != playing && s.State != armed && !(s.State == buffering && d.playRequested) {
			return s, fmt.Errorf("cannot pause while the device is %s", s.State)
		}
		op = cmdPause
	case "resume":
		if s.State != paused {
			return s, fmt.Errorf("cannot resume while the device is %s", s.State)
		}
		op = cmdResume
	case "stop":
		if !s.State.active() {
			if d.stop != nil {
				d.stop()
			}
			return s, nil
		}
		op = cmdStop
	default:
		return s, fmt.Errorf("unknown MicBridge command %q", req.Command)
	}
	result, err := sendCommand(d.link, d.Transport, op, s.Session)
	result.SampleRate, result.Channels = d.sampleRate, d.channels
	if err == nil && op == cmdStop && d.stop != nil {
		d.stop()
	}
	return result, err
}

func (d *daemon) rename(suffix string) error {
	if !deviceSuffix.MatchString(suffix) {
		return errors.New("name suffix must be 1–16 ASCII letters, digits, hyphens, or underscores")
	}
	var before, after [28]byte
	n, err := d.link.readName(before[:])
	if err != nil {
		return fmt.Errorf("read device name: %w", err)
	}
	if n < 13 || n > len(before) {
		return errors.New("the device does not support saving its name")
	}
	if err := d.link.writeName([]byte(suffix)); err != nil {
		return fmt.Errorf("save device name: %w", err)
	}
	n, err = d.link.readName(after[:])
	if err != nil {
		return fmt.Errorf("verify saved device name: %w", err)
	}
	if n != 12+len(suffix) || string(after[:12]) != string(before[:12]) || string(after[12:n]) != suffix {
		return errors.New("the device did not save the name")
	}
	return nil
}

func (d *daemon) setFormat(ctx context.Context, s audioStatus, rate uint16, channels uint8) (audioStatus, error) {
	if d.streamActive {
		return s, errors.New("stop streaming before changing the microphone format")
	}
	profile, err := readProfile(d.link)
	if err != nil {
		return s, err
	}
	if profile.rate == 0 {
		return s, errors.New("update the device firmware to change the microphone format")
	}
	if profile.rate == rate && profile.channels == channels {
		return s, nil
	}
	op, value := byte(cmdSampleRate), uint32(rate)
	if profile.supportsChannels {
		op, value = cmdFormat, value|uint32(channels)<<16
	} else if channels != profile.channels {
		return s, errors.New("update the device firmware to change its channel count")
	}
	updated, err := sendCommand(d.link, d.Transport, op, value)
	if err != nil {
		return s, err
	}
	d.sampleRate, d.channels = rate, channels
	if d.Transport == usb {
		d.link.close()
		d.link = nil
		l, err := connectUSB(ctx, d.ID, audioProfile{rate: rate, channels: channels})
		if err != nil {
			return s, fmt.Errorf("microphone format saved but USB reconnection failed: %w", err)
		}
		d.link = l
		updated, err = readStatus(l, usb)
		if err != nil {
			return s, err
		}
	}
	updated.SampleRate, updated.Channels = d.sampleRate, d.channels
	return updated, nil
}
