package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"
)

type bleAckQueue chan audioStatus

func (q bleAckQueue) publish(data []byte) {
	status, err := decodeAudioStatus(data, bt)
	if err != nil {
		return
	}
	select {
	case <-q:
	default:
	}
	select {
	case q <- status:
	default:
	}
}

func (d *daemon) feedBluetooth(ctx context.Context, input io.Reader, initial audioStatus) (audioStatus, error) {
	var acks <-chan audioStatus
	if source, ok := d.link.(interface{ audioAcks() <-chan audioStatus }); ok && initial.MTU >= audioStatusSize+3 {
		acks = source.audioAcks()
	}
	frames := 24
	if acks != nil {
		frames = 40
	}
	payload := payloadBytes(bt, initial)
	buffer := make([]byte, payload)
	window := uint32(payload * frames)
	preload := min(initial.Total, initial.Preload)
	var sent uint32
	var started bool
	var ackDeadline time.Time
	s := initial
	for {
		if err := ctx.Err(); err != nil {
			return s, err
		}
		if s.Session != initial.Session {
			return s, errors.New("device audio session changed")
		}
		if s.State == failed || s.Result != 0 || s.Received > sent {
			return s, fmt.Errorf("device rejected audio at byte %d (result %d)", s.Received, s.Result)
		}
		if s.State == done || s.State == idle {
			return s, nil
		}
		d.mu.Lock()
		hold := d.holdPlayback
		d.mu.Unlock()
		limit := initial.Total
		if !started && !hold && s.Received >= preload {
			d.mu.Lock()
			if err := ctx.Err(); err != nil {
				d.mu.Unlock()
				return s, err
			}
			next, err := d.playStream(s.Session)
			d.playRequested = err == nil
			d.mu.Unlock()
			if err != nil {
				return s, err
			}
			started, s = true, next
			continue
		}
		if !started && !hold {
			limit = preload
		}
		end := s.Received + min(limit-s.Received, s.Capacity-s.Buffered, window)
		if end > sent {
			if sent == s.Received {
				ackDeadline = time.Now().Add(5 * time.Second)
			}
			d.mu.Lock()
			offset, err := d.writeBurst(ctx, input, s.Session, sent, end-sent, buffer)
			d.mu.Unlock()
			if err != nil {
				return s, err
			}
			sent = offset
		}
		if sent > s.Received && time.Now().After(ackDeadline) {
			return s, fmt.Errorf("device acknowledged %d of %d bytes", s.Received, sent)
		}
		next, err := d.bluetoothProgress(ctx, acks, s, sent)
		if err != nil {
			return s, err
		}
		if next.Received > s.Received {
			ackDeadline = time.Now().Add(5 * time.Second)
		}
		s = next
	}
}

func (d *daemon) bluetoothProgress(ctx context.Context, acks <-chan audioStatus, previous audioStatus, sent uint32) (audioStatus, error) {
	switch {
	case sent == previous.Received:
		if err := wait(ctx, 50*time.Millisecond); err != nil {
			return previous, err
		}
	case acks != nil:
		timer := time.NewTimer(80 * time.Millisecond)
		defer timer.Stop()
	waitForAck:
		for {
			select {
			case <-ctx.Done():
				return previous, ctx.Err()
			case <-timer.C:
				break waitForAck
			case updated := <-acks:
				if updated.Session == previous.Session && (updated.Received > previous.Received || updated.State == failed) {
					return updated, nil
				}
			}
		}
	default:
		if err := wait(ctx, 5*time.Millisecond); err != nil {
			return previous, err
		}
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	return readStatus(d.link, bt)
}
