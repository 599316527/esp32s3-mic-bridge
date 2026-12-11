package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"
)

func (d *daemon) stream(ctx context.Context, path string, seconds uint32) (audioStatus, error) {
	if seconds < 3 || seconds > 30 {
		return audioStatus{}, errors.New("preload must be between 3 and 30 seconds")
	}
	file, err := openAudio(path)
	if err != nil {
		return audioStatus{}, fmt.Errorf("open WAV: %w", err)
	}
	defer file.Close()
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	d.mu.Lock()
	if d.link == nil {
		d.mu.Unlock()
		return audioStatus{}, errNoConnection
	}
	if d.streamActive {
		d.mu.Unlock()
		return audioStatus{}, errors.New("an audio stream is already active")
	}
	if d.writing {
		d.mu.Unlock()
		return audioStatus{}, errDownloading
	}
	d.streamActive, d.stop = true, cancel
	rate, channels := d.sampleRate, d.channels
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.streamActive, d.playRequested, d.stop = false, false, nil
		d.mu.Unlock()
	}()
	total, err := seekPCM(file, rate, channels)
	if err != nil {
		return audioStatus{}, err
	}
	started, err := d.beginStream(runCtx, total, seconds)
	if err != nil {
		if ctx.Err() == nil && runCtx.Err() != nil {
			return audioStatus{State: idle, SampleRate: rate, Channels: channels}, nil
		}
		return audioStatus{}, err
	}
	result, err := d.feedStream(runCtx, file, started)
	if err != nil {
		cleanup, stopErr := d.stopStream(started.Session)
		if ctx.Err() == nil && runCtx.Err() != nil && stopErr == nil {
			cleanup.SampleRate, cleanup.Channels = rate, channels
			return cleanup, nil
		}
		return result, errors.Join(err, stopErr)
	}
	result.SampleRate, result.Channels = rate, channels
	return result, nil
}

func (d *daemon) beginStream(ctx context.Context, total, seconds uint32) (audioStatus, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for {
		d.mu.Lock()
		if err := ctx.Err(); err != nil {
			d.mu.Unlock()
			return audioStatus{}, err
		}
		s, err := readStatus(d.link, d.Transport)
		if err != nil || s.State.active() {
			d.mu.Unlock()
			if err == nil {
				err = errors.New("the device is already streaming. Stop it first")
			}
			return s, err
		}
		if s.Ready {
			if _, err := sendCommand(d.link, d.Transport, cmdPreload, seconds); err != nil {
				d.mu.Unlock()
				return audioStatus{}, err
			}
			op := byte(cmdBegin)
			if d.channels == 2 {
				op = cmdBeginStereo
			}
			s, err := sendCommand(d.link, d.Transport, op, total)
			d.mu.Unlock()
			return s, err
		}
		d.mu.Unlock()
		if err := wait(ctx, 100*time.Millisecond); err != nil {
			return audioStatus{}, fmt.Errorf("wait for audio link: %w", err)
		}
	}
}

func (d *daemon) stopStream(session uint32) (audioStatus, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	s, err := readStatus(d.link, d.Transport)
	if err != nil || s.Session != session || !s.State.active() {
		return s, err
	}
	return sendCommand(d.link, d.Transport, cmdStop, session)
}

func (d *daemon) feedStream(ctx context.Context, input io.Reader, initial audioStatus) (audioStatus, error) {
	if d.Transport == bt {
		return d.feedBluetooth(ctx, input, initial)
	}
	payload := payloadBytes(d.Transport, initial)
	buffer := make([]byte, payload)
	preload := min(initial.Total, initial.Preload)
	var offset uint32
	var started bool
	var ackDeadline time.Time
	for {
		if err := ctx.Err(); err != nil {
			return audioStatus{}, err
		}
		d.mu.Lock()
		s, err := readStatus(d.link, d.Transport)
		if err == nil {
			switch {
			case s.Session != initial.Session:
				err = errors.New("device audio session changed")
			case s.State == failed || s.Result != 0:
				err = fmt.Errorf("device rejected audio at byte %d (result %d)", s.Received, s.Result)
			case s.State == done || s.State == idle:
				d.mu.Unlock()
				return s, nil
			case s.Received != offset:
				if time.Now().After(ackDeadline) {
					err = fmt.Errorf("device acknowledged %d of %d bytes", s.Received, offset)
				}
			case !started && offset >= preload:
				_, err = sendCommand(d.link, d.Transport, cmdPlay, s.Session)
				started = err == nil
				d.playRequested = started
			default:
				limit := initial.Total
				if !started {
					limit = preload
				}
				count := min(limit-offset, s.Capacity-s.Buffered, uint32(payload))
				if count > 0 {
					offset, err = d.writeBurst(ctx, input, s.Session, offset, count, buffer)
					ackDeadline = time.Now().Add(5 * time.Second)
				}
			}
		}
		d.mu.Unlock()
		if err != nil {
			return s, err
		}
		if err := wait(ctx, 10*time.Millisecond); err != nil {
			return s, err
		}
	}
}

func (d *daemon) writeBurst(ctx context.Context, input io.Reader, session, offset, count uint32, scratch []byte) (uint32, error) {
	end := offset + count
	for offset < end {
		if err := ctx.Err(); err != nil {
			return offset, err
		}
		chunk := scratch[:min(uint32(len(scratch)), end-offset)]
		if _, err := io.ReadFull(input, chunk); err != nil {
			return offset, fmt.Errorf("read WAV audio: %w", err)
		}
		if err := writeFrame(d.link, d.Transport, session, offset, chunk); err != nil {
			return offset, fmt.Errorf("upload audio at byte %d: %w", offset, err)
		}
		offset += uint32(len(chunk))
	}
	return offset, nil
}
