package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
)

var errRestartUnsupported = errors.New("the device firmware does not support restarting")

func versionParts(version string) (parts [3]int, valid bool) {
	n, _ := fmt.Sscanf(version, "%d.%d.%d", &parts[0], &parts[1], &parts[2])
	return parts, n == len(parts)
}

func olderFirmware(version string) bool {
	installed, known := versionParts(version)
	latest, _ := versionParts(cliVersion)
	return known && installed[0] == latest[0] && slices.Compare(installed[:], latest[:]) < 0
}

func (d *daemon) open(ctx context.Context) (audioStatus, error) {
	var l link
	var err error
	if d.Transport == usb {
		l, err = connectUSB(ctx, d.ID, audioProfile{})
	} else {
		l, err = connectBLE(ctx, d.ID)
	}
	if err != nil {
		return audioStatus{}, err
	}
	s, err := d.initialize(l)
	if err != nil {
		l.close()
		return s, err
	}
	d.link = l
	return s, nil
}

func readNextTrackRequest(l link) (byte, bool, error) {
	if device, ok := l.(interface{ nextTrackRequest() (byte, bool, error) }); ok {
		return device.nextTrackRequest()
	}
	return 0, false, nil
}

func (d *daemon) initialize(l link) (audioStatus, error) {
	s, err := readStatus(l, d.Transport)
	if err != nil {
		return s, err
	}
	var version [32]byte
	n, err := l.version(version[:])
	if err != nil || n < 0 || n > len(version) {
		return s, errors.Join(errors.New("read device firmware version"), err)
	}
	firmware := string(version[:n])
	installed, known := versionParts(firmware)
	latest, _ := versionParts(cliVersion)
	if known && installed[0] != latest[0] {
		return s, fmt.Errorf("firmware %s is incompatible with CLI %s", firmware, cliVersion)
	}
	profile, err := readProfile(l)
	if err != nil {
		return s, fmt.Errorf("read microphone profile: %w", err)
	}
	s.Channels = 1
	if profile.rate != 0 {
		s.SampleRate, s.Channels = profile.rate, profile.channels
	}
	var name [28]byte
	n, err = l.readName(name[:])
	if err != nil {
		return s, fmt.Errorf("read device name: %w", err)
	}
	if n >= 13 && n <= len(name) {
		d.name, d.serial = "MicBridge-"+string(name[12:n]), string(name[:12])
	}
	count, supported, err := l.streamRequest()
	if err != nil {
		return s, fmt.Errorf("read device play button: %w", err)
	}
	next, canSkip, err := readNextTrackRequest(l)
	if err != nil {
		return s, fmt.Errorf("read device next track button: %w", err)
	}
	d.firmware, d.sampleRate, d.channels = firmware, s.SampleRate, s.Channels
	d.buttonCount, d.buttonReady = count, supported
	d.nextCount, d.nextReady = next, canSkip
	return s, nil
}

func (d *daemon) closeLink() {
	if d.link != nil {
		d.link.close()
		d.link = nil
	}
	d.buttonReady = false
	d.nextReady = false
}

func (d *daemon) updateConnection(ctx context.Context) {
	ticker := time.NewTicker(400 * time.Millisecond)
	defer ticker.Stop()
	var playback sync.WaitGroup
	defer playback.Wait()
	var retry time.Time
	var attempts uint
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		d.mu.Lock()
		if d.writing {
			d.mu.Unlock()
			continue
		}
		if d.link == nil {
			if !d.streamActive && !time.Now().Before(retry) && attempts < 4 {
				if prefs, err := loadPreferences(); err == nil && prefs.AutoReconnect {
					ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
					_, err = d.open(ctx)
					cancel()
					if err != nil {
						retry = time.Now().Add(time.Second << attempts)
						attempts++
					}
				}
			}
			d.mu.Unlock()
			continue
		}
		attempts = 0
		count, supported, err := d.link.streamRequest()
		skip := false
		if err == nil && d.nextReady {
			next, canSkip, nextErr := readNextTrackRequest(d.link)
			skip = nextErr == nil && canSkip && next != d.nextCount
			if nextErr == nil {
				d.nextCount, d.nextReady = next, canSkip
			} else {
				err = nextErr
			}
		}
		if !supported && err == nil && !d.streamActive {
			_, err = readStatus(d.link, d.Transport)
		}
		if err != nil && !d.streamActive {
			d.closeLink()
			retry = time.Now().Add(time.Second)
		}
		pressed := supported && d.buttonReady && count != d.buttonCount
		d.buttonReady, d.buttonCount = supported, count
		active := d.streamActive
		d.mu.Unlock()
		if skip && active {
			targets, err := connectedTargets("")
			if err != nil {
				d.reportEvent(err)
			} else {
				for _, result := range eachDevice(ctx, targets, request{Command: "next"}) {
					d.reportEvent(result.err)
				}
			}
		}
		if pressed {
			if active {
				targets, err := connectedTargets("")
				if err != nil {
					d.reportEvent(err)
				} else {
					for _, r := range eachDevice(ctx, targets, request{Command: "toggle"}) {
						d.reportEvent(r.err)
					}
				}
			} else {
				playback.Add(1)
				go func() {
					defer playback.Done()
					d.playSaved(ctx)
				}()
			}
		}
	}
}

func (d *daemon) reportEvent(err error) {
	if err != nil {
		d.mu.Lock()
		d.event = err.Error()
		d.mu.Unlock()
	}
}

func (d *daemon) playSaved(ctx context.Context) {
	prefs, err := loadPreferences()
	if err != nil {
		d.reportEvent(err)
		return
	}
	if len(prefs.Playlist) == 0 {
		return
	}
	targets, err := connectedTargets("")
	if err != nil {
		d.reportEvent(err)
		return
	}
	for {
		for _, path := range prefs.Playlist {
			for _, r := range eachDevice(ctx, targets, request{Command: streamCommand(prefs.Compress), Path: path, Preload: 1}) {
				if r.err != nil || r.reply.Status.State == idle {
					d.reportEvent(r.err)
					return
				}
			}
		}
		if !prefs.Loop {
			return
		}
	}
}

func (d *daemon) reconnectStream(ctx context.Context, rate uint16, channels uint8) error {
	prefs, err := loadPreferences()
	if err != nil {
		return err
	}
	if !prefs.AutoReconnect {
		return errors.New("automatic reconnection is disabled")
	}
	for delay := time.Second; delay <= 8*time.Second; delay *= 2 {
		if err := wait(ctx, delay); err != nil {
			return err
		}
		d.mu.Lock()
		retry, cancel := context.WithTimeout(ctx, 8*time.Second)
		_, err = d.open(retry)
		cancel()
		same := d.sampleRate == rate && d.channels == channels
		d.mu.Unlock()
		if err == nil {
			if !same {
				return errors.New("microphone format changed during reconnection")
			}
			return nil
		}
	}
	return fmt.Errorf("reconnect: %w", err)
}

func (d *daemon) reboot() error {
	if d.streamActive {
		return errors.New("stop streaming before restarting the device")
	}
	if err := d.link.restart(); err != nil {
		return err
	}
	d.closeLink()
	return nil
}

func (d *daemon) deviceIdentity() target {
	identity := d.target
	identity.Name, identity.Serial = d.name, strings.ToUpper(d.serial)
	return identity
}
