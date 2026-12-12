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
	Command     string          `json:"command"`
	ID          string          `json:"id,omitempty"`
	Path        string          `json:"path,omitempty"`
	Files       []string        `json:"files,omitempty"`
	Tracks      []downloadTrack `json:"tracks,omitempty"`
	Plan        bool            `json:"plan,omitempty"`
	Preload     uint32          `json:"preload,omitempty"`
	WaitForPlay bool            `json:"waitForPlay,omitempty"`
	Rate        uint32          `json:"rate,omitempty"`
	Channels    uint8           `json:"channels,omitempty"`
	Overwrite   bool            `json:"overwrite,omitempty"`
	StoreNames  bool            `json:"storeNames,omitempty"`
	Compress    bool            `json:"compress,omitempty"`
	Indexes     []int           `json:"indexes,omitempty"`
	Suffix      string          `json:"suffix,omitempty"`
	Restart     bool            `json:"restart,omitempty"`
}

type response struct {
	Target     target          `json:"target"`
	Firmware   string          `json:"firmware,omitempty"`
	Status     audioStatus     `json:"status"`
	Download   *downloadReport `json:"download,omitempty"`
	Storage    *storageStatus  `json:"storage,omitempty"`
	Offline    *offlineReport  `json:"offline,omitempty"`
	Connection string          `json:"connection,omitempty"`
	Event      string          `json:"event,omitempty"`
	Error      string          `json:"error,omitempty"`
}

type daemon struct {
	target
	link
	firmware       string
	sampleRate     uint16
	channels       uint8
	mu             sync.Mutex
	streamActive   bool
	holdPlayback   bool
	writing        bool
	playRequested  bool
	stop           context.CancelFunc
	next           context.CancelFunc
	name, serial   string
	event          string
	buttonCount    byte
	buttonReady    bool
	nextCount      byte
	nextReady      bool
	streamProgress func(audioStatus) audioStatus
	resumePaused   bool
	transfer       storageStatus
}

var errDaemonBusy = errors.New("this MicBridge connection is already active or opening")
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
	lock, err := lockDaemon(selected)
	if err != nil {
		return err
	}
	defer lock.Close()
	d := &daemon{target: selected}
	s, err := d.open(ctx)
	if err != nil {
		return err
	}
	defer func() {
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.link != nil {
			if device, ok := d.link.(usbSession); ok {
				_ = device.releaseStreamLink()
			}
			d.link.close()
		}
	}()
	identity := d.deviceIdentity()
	if identity.Serial != "" {
		lock, err := lockDaemon(target{Transport: "board", ID: identity.Serial})
		if errors.Is(err, errDaemonBusy) {
			return fmt.Errorf("device %s is already connected", identity.Serial)
		}
		if err != nil {
			return err
		}
		defer lock.Close()
	}
	listener, err := listenDaemon(selected)
	if err != nil {
		return fmt.Errorf("listen for MicBridge commands: %w", err)
	}
	defer listener.Close()
	dir, err := stateDir()
	if err != nil {
		return err
	}
	record := filepath.Join(dir, daemonKey(selected)+".device")
	if err := saveJSON(record, identity); err != nil {
		return err
	}
	defer os.Remove(record)
	childCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	srv := &http.Server{ReadHeaderTimeout: 3 * time.Second, BaseContext: func(net.Listener) context.Context { return childCtx }}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req request
		var out response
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
		} else if req.Command == "download" || req.Command == "download-with-names" || req.Command == "download-configured" {
			req.StoreNames = req.StoreNames || req.Command == "download-with-names"
			report, err := d.download(r.Context(), req)
			out.Download = &report
			if err != nil {
				out.Error = err.Error()
			}
		} else if req.Command == "offline-list" || req.Command == "offline-delete" {
			report, err := d.offline(r.Context(), req.Indexes)
			out.Offline = &report
			if err != nil {
				out.Error = err.Error()
			}
		} else if req.Command != "events" {
			s, err := d.handle(r.Context(), req)
			out.Status = s
			if err != nil {
				out.Error = err.Error()
			}
		}
		d.mu.Lock()
		out.Target, out.Firmware, out.Event = d.deviceIdentity(), d.firmware, d.event
		if req.Command == "status" && d.writing {
			progress := d.transfer
			out.Storage = &progress
		}
		if d.link == nil {
			out.Connection = "disconnected"
		}
		d.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
	})
	if err := json.NewEncoder(os.Stdout).Encode(response{Target: identity, Firmware: d.firmware, Status: s}); err != nil {
		return err
	}
	monitored := make(chan struct{})
	go func() {
		defer close(monitored)
		d.updateConnection(childCtx)
	}()
	defer func() {
		cancel()
		<-monitored
	}()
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

func (d *daemon) handle(ctx context.Context, req request) (audioStatus, error) {
	if req.Command == "stream" || req.Command == "stream-opus" {
		return d.stream(ctx, req.Path, req.Preload, req.WaitForPlay, req.Command == "stream-opus")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if req.Command == "next" {
		if d.next != nil {
			d.next()
		}
		return audioStatus{}, nil
	}
	if d.link == nil {
		if req.Command == "reconnect" && !d.streamActive {
			return d.open(ctx)
		}
		if req.Command == "stop" && d.stop != nil {
			d.stop()
			return audioStatus{State: idle}, nil
		}
		if req.Command == "status" {
			return audioStatus{}, nil
		}
		return audioStatus{}, errNoConnection
	}
	if d.writing {
		if req.Command == "status" {
			return audioStatus{}, nil
		}
		return audioStatus{}, errDownloading
	}
	s, err := readStatus(d.link, d.Transport)
	s.SampleRate, s.Channels = d.sampleRate, d.channels
	if err == nil && req.Command == "status" && d.streamProgress != nil {
		s = d.streamProgress(s)
	}
	if err != nil || req.Command == "status" || req.Command == "reconnect" {
		return s, err
	}
	var op byte
	switch req.Command {
	case "rename":
		if d.streamActive {
			return s, errors.New("stop streaming before editing the device")
		}
		if err := d.rename(req.Suffix); err != nil {
			return s, err
		}
		if req.Restart {
			return s, d.reboot()
		}
		return s, nil
	case "restart":
		return s, d.reboot()
	case "configure":
		if d.streamActive {
			return s, errors.New("stop streaming before editing the device")
		}
		if (req.Rate != 0 && !validSampleRate(req.Rate)) || req.Channels > 2 ||
			(req.Suffix != "" && !deviceSuffix.MatchString(req.Suffix)) {
			return s, errors.New("invalid device name or microphone format")
		}
		if req.Rate != 0 || req.Channels != 0 {
			rate, channels := d.sampleRate, d.channels
			if req.Rate != 0 {
				rate = uint16(req.Rate)
			}
			if req.Channels != 0 {
				channels = req.Channels
			}
			s, err = d.setFormat(ctx, s, rate, channels)
			if err != nil {
				return s, err
			}
		}
		if req.Suffix != "" {
			if err := d.rename(req.Suffix); err != nil {
				return s, err
			}
		}
		if req.Restart {
			return s, d.reboot()
		}
		return s, nil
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
		if d.holdPlayback {
			d.holdPlayback = false
			return s, nil
		}
		if s.State != paused {
			return s, fmt.Errorf("cannot resume while the device is %s", s.State)
		}
		op = cmdResume
	case "toggle":
		if d.holdPlayback {
			d.holdPlayback = false
			return s, nil
		}
		if s.State == paused {
			op = cmdResume
		} else if s.State.active() && d.playRequested {
			op = cmdPause
		} else {
			return s, nil
		}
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
	d.name = "MicBridge-" + suffix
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
		d.closeLink()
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
