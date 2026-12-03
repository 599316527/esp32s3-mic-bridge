package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"time"
)

type transport string

const (
	usb        transport = "usb"
	bt         transport = "bt"
	bleService           = "83b90001-0c40-4b33-ae46-8a7b612bed12"
)

type target struct {
	Transport transport `json:"transport"`
	ID        string    `json:"id"`
	Name      string    `json:"name,omitempty"`
}

type link interface {
	status([]byte) (int, error)
	version([]byte) (int, error)
	command([]byte) error
	write([]byte) error
	close()
}

type state uint8

const (
	idle state = iota
	buffering
	armed
	playing
	done
	failed
	paused
)

func (s state) String() string {
	return [...]string{"idle", "buffering", "armed", "playing", "done", "failed", "paused"}[s]
}

func (s state) active() bool { return s == buffering || s == armed || s == playing || s == paused }

const (
	cmdBegin   = 1
	cmdPlay    = 2
	cmdStop    = 3
	cmdPause   = 4
	cmdResume  = 5
	cmdPreload = 6
)

var errDeviceMissing = errors.New("device not found")

type audioStatus struct {
	State      state  `json:"state"`
	Capture    bool   `json:"capture"`
	Result     byte   `json:"result"`
	Session    uint32 `json:"session"`
	Total      uint32 `json:"total"`
	Received   uint32 `json:"received"`
	Played     uint32 `json:"played"`
	Buffered   uint32 `json:"buffered"`
	Capacity   uint32 `json:"capacity"`
	Preload    uint32 `json:"preload"`
	Underruns  uint32 `json:"underruns"`
	SampleRate uint16 `json:"sample_rate"`
	MTU        uint16 `json:"mtu"`
	Ready      bool   `json:"ready"`
}

func readStatus(l link, mode transport) (audioStatus, error) {
	var b [40]byte
	n, err := l.status(b[:])
	if err != nil {
		return audioStatus{}, fmt.Errorf("read device status: %w", err)
	}
	version := byte(5)
	if mode == usb {
		version = 6
	}
	if n != len(b) || b[0] != version || state(b[1]) > paused || b[3] > 3 {
		return audioStatus{}, fmt.Errorf("incompatible audio protocol: got version %d and %d bytes, want version %d and 40 bytes", b[0], n, version)
	}
	le := binary.LittleEndian
	s := audioStatus{
		State: state(b[1]), Capture: b[2] == 1, Result: b[3], Session: le.Uint32(b[4:]),
		Total: le.Uint32(b[8:]), Received: le.Uint32(b[12:]), Played: le.Uint32(b[16:]),
		Buffered: le.Uint32(b[20:]), Capacity: le.Uint32(b[24:]), Preload: le.Uint32(b[28:]),
		Underruns: le.Uint32(b[32:]), Ready: b[39] == 1,
	}
	if mode == usb {
		s.SampleRate = le.Uint16(b[36:])
	} else {
		s.SampleRate, s.MTU = 16000, le.Uint16(b[36:])
		if s.MTU < 23 || s.MTU > 517 {
			return audioStatus{}, fmt.Errorf("invalid Bluetooth MTU %d", s.MTU)
		}
	}
	if s.Buffered > s.Capacity || s.Received > s.Total || s.Played > s.Received ||
		(s.Total|s.Received|s.Played|s.Buffered|s.Capacity|s.Preload)&1 != 0 {
		return audioStatus{}, errors.New("device returned invalid audio counters")
	}
	return s, nil
}

func sendCommand(l link, mode transport, opcode byte, value uint32) (audioStatus, error) {
	var command [5]byte
	command[0] = opcode
	binary.LittleEndian.PutUint32(command[1:], value)
	if err := l.command(command[:]); err != nil {
		return audioStatus{}, fmt.Errorf("device rejected command %d: %w", opcode, err)
	}
	s, err := readStatus(l, mode)
	if err == nil && s.Result != 0 {
		return s, fmt.Errorf("device rejected command %d (result %d)", opcode, s.Result)
	}
	return s, err
}

func payloadBytes(mode transport, s audioStatus) int {
	if mode == usb {
		return 4084
	}
	return (min(512, int(s.MTU)-3) - 8) &^ 1
}

func writeFrame(l link, mode transport, session, offset uint32, pcm []byte) error {
	var frame [4096]byte
	binary.LittleEndian.PutUint32(frame[0:], session)
	binary.LittleEndian.PutUint32(frame[4:], offset)
	if mode == usb {
		binary.LittleEndian.PutUint32(frame[8:], uint32(len(pcm)))
		copy(frame[12:], pcm)
		return l.write(frame[:])
	}
	copy(frame[8:], pcm)
	return l.write(frame[:8+len(pcm)])
}

func wait(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
