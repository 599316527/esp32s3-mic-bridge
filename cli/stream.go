package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"time"
)

var errNextTrack = errors.New("next track requested")

func (d *daemon) stream(ctx context.Context, path string, seconds uint32, waitForPlay, compress bool) (audioStatus, error) {
	if seconds < 1 || seconds > 30 {
		return audioStatus{}, errors.New("preload must be between 1 and 30 seconds")
	}
	runCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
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
	if compress && !firmwareAtLeast(d.firmware, 0, 3, 1) {
		d.mu.Unlock()
		return audioStatus{}, errors.New("compressed streaming requires firmware 0.3.1 or later")
	}
	d.streamActive, d.holdPlayback = true, waitForPlay
	d.stop = func() { cancel(context.Canceled) }
	d.next = func() { cancel(errNextTrack) }
	rate, channels := d.sampleRate, d.channels
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.streamActive, d.playRequested, d.stop = false, false, nil
		d.next = nil
		d.holdPlayback = false
		d.streamProgress, d.resumePaused = nil, false
		d.mu.Unlock()
	}()
	cancelledStatus := func() audioStatus {
		s := audioStatus{State: idle, SampleRate: rate, Channels: channels}
		if errors.Is(context.Cause(runCtx), errNextTrack) {
			s.State = done
		}
		return s
	}
	var packed []byte
	var file pcmInput
	var totalPCM uint32
	frameBytes := uint32(channels) * 2
	var err error
	if compress {
		packets := math.MaxInt32 / (uint32(rate) * frameBytes / 50)
		var truncated bool
		packed, truncated, err = prepareOpus(runCtx, path, channels, 8+packets*80*uint32(channels))
		if err == nil {
			if truncated {
				err = errors.New("audio exceeds the device's playback length limit")
			} else {
				frames := binary.LittleEndian.Uint32(packed[4:])
				totalPCM = uint32((uint64(frames)*uint64(rate)+47999)/48000) * frameBytes
			}
		}
	} else {
		file, err = preparePCM(runCtx, path, uint32(rate), channels, math.MaxInt32)
		if err == nil {
			defer file.Close()
			totalPCM = file.bytes
		}
	}
	if err != nil {
		if ctx.Err() == nil && runCtx.Err() != nil {
			return cancelledStatus(), nil
		}
		return audioStatus{}, err
	}
	var offset uint32
	for {
		var input io.Reader = file
		wireTotal := totalPCM - offset
		base := offset
		position := func(wire uint32) uint32 { return min(totalPCM, wire+base) }
		if compress {
			input, wireTotal, position = opusStreamInput(packed, rate, channels, base, totalPCM)
		} else {
			if _, err := file.Seek(file.start+int64(offset), io.SeekStart); err != nil {
				return audioStatus{}, err
			}
		}
		progress := func(s audioStatus) audioStatus {
			s.Played, s.Received, s.Total = position(s.Played), position(s.Received), totalPCM
			return s
		}
		started, err := d.beginStream(runCtx, wireTotal, seconds, compress)
		result := started
		if err == nil {
			d.mu.Lock()
			d.streamProgress = progress
			d.mu.Unlock()
			result, err = d.feedStream(runCtx, input, started)
		}
		result.SampleRate, result.Channels = rate, channels
		result = progress(result)
		if err == nil {
			return result, nil
		}
		if ctx.Err() == nil && runCtx.Err() != nil {
			if started.Session != 0 {
				if _, err := d.stopStream(started.Session); err != nil && !errors.Is(err, errNoConnection) {
					return result, err
				}
			}
			return cancelledStatus(), nil
		}
		d.mu.Lock()
		_, linkErr := readStatus(d.link, d.Transport)
		if linkErr != nil {
			d.closeLink()
			d.event = "Connection lost during streaming"
			d.resumePaused = result.State == paused
			d.playRequested = false
		}
		d.mu.Unlock()
		if ctx.Err() != nil || linkErr == nil {
			if started.Session != 0 {
				_, stopErr := d.stopStream(started.Session)
				err = errors.Join(err, stopErr)
			}
			return result, err
		}
		offset = result.Played - result.Played%frameBytes
		if offset == totalPCM {
			result.State = done
			return result, nil
		}
		if retryErr := d.reconnectStream(runCtx, rate, channels); retryErr != nil {
			if ctx.Err() == nil && runCtx.Err() != nil {
				return cancelledStatus(), nil
			}
			return result, errors.Join(err, retryErr)
		}
		d.mu.Lock()
		d.event = "Reconnected. Resuming the audio stream"
		d.mu.Unlock()
	}
}

func opusStreamInput(packed []byte, rate uint16, channels uint8, offset, total uint32) (io.Reader, uint32, func(uint32) uint32) {
	packet, frame := uint32(channels)*80, uint32(channels)*2
	le := binary.LittleEndian
	frames, initialSkip := le.Uint32(packed[4:]), le.Uint32(packed)
	start := uint32(uint64(offset/frame) * 48000 / uint64(rate))
	position := start + initialSkip
	priming := position % 960
	data := packed[8+position/960*packet:]
	var header [8]byte
	le.PutUint32(header[:], priming)
	le.PutUint32(header[4:], frames-start)
	size := uint32(len(data)) + 8
	return io.MultiReader(bytes.NewReader(header[:]), bytes.NewReader(data)), size, func(wire uint32) uint32 {
		if wire >= size {
			return total
		}
		if wire <= 8 {
			return offset
		}
		frames := (wire - 8) / packet * 960
		if frames <= priming {
			return offset
		}
		return min(total, offset+uint32(uint64(frames-priming)*uint64(rate)/48000)*frame)
	}
}

func (d *daemon) beginStream(ctx context.Context, total, seconds uint32, compress bool) (audioStatus, error) {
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
			if compress {
				op = cmdBeginOpus
			} else if d.channels == 2 {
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
	if d.link == nil {
		return audioStatus{}, errNoConnection
	}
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
	last := initial
	for {
		if err := ctx.Err(); err != nil {
			return last, err
		}
		d.mu.Lock()
		s, err := readStatus(d.link, d.Transport)
		if err == nil {
			last = s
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
			case !started && offset >= preload && !d.holdPlayback:
				_, err = d.playStream(s.Session)
				started = err == nil
				d.playRequested = started
			default:
				limit := initial.Total
				if !started && !d.holdPlayback {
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
			return last, err
		}
		if err := wait(ctx, 10*time.Millisecond); err != nil {
			return s, err
		}
	}
}

func (d *daemon) playStream(session uint32) (audioStatus, error) {
	state, err := sendCommand(d.link, d.Transport, cmdPlay, session)
	if err == nil && d.resumePaused {
		state, err = sendCommand(d.link, d.Transport, cmdPause, session)
		d.resumePaused = false
	}
	return state, err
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
