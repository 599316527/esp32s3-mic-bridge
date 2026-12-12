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
	usb                  transport = "usb"
	bt                   transport = "bt"
	bleService                     = "83b90001-0c40-4b33-ae46-8a7b612bed12"
	bleAckUUID                     = "83b9000a-0c40-4b33-ae46-8a7b612bed12"
	bleRestartUUID                 = "83b90007-0c40-4b33-ae46-8a7b612bed12"
	bleStreamRequestUUID           = "83b90008-0c40-4b33-ae46-8a7b612bed12"
	bleNextTrackUUID               = "83b9000e-0c40-4b33-ae46-8a7b612bed12"
	bleStoreUUID                   = "83b9000c-0c40-4b33-ae46-8a7b612bed12"
	bleStoreSegmentsUUID           = "83b9000d-0c40-4b33-ae46-8a7b612bed12"
	audioStatusSize                = 40
)

type target struct {
	Transport transport `json:"transport"`
	ID        string    `json:"id"`
	Name      string    `json:"name,omitempty"`
	Serial    string    `json:"serial,omitempty"`
}

type link interface {
	status([]byte) (int, error)
	version([]byte) (int, error)
	profile([]byte) (int, error)
	channels([]byte) (int, error)
	readName([]byte) (int, error)
	writeName([]byte) error
	restart() error
	streamRequest() (byte, bool, error)
	storeStatus([]byte) (int, error)
	storeSegments(uint16, []byte) (int, error)
	storeCommand([]byte) error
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
	cmdBegin       = 1
	cmdPlay        = 2
	cmdStop        = 3
	cmdPause       = 4
	cmdResume      = 5
	cmdPreload     = 6
	cmdSampleRate  = 7
	cmdFormat      = 8
	cmdBeginStereo = 9
	cmdBeginOpus   = 10
)

var errDeviceMissing = errors.New("device not found")

func validSampleRate(rate uint32) bool {
	return rate == 16000 || rate == 24000 || rate == 32000 || rate == 48000
}

type audioProfile struct {
	rate             uint16
	ready            bool
	channels         uint8
	supportsChannels bool
}

func readProfile(l link) (audioProfile, error) {
	var data [3]byte
	n, err := l.profile(data[:])
	if err != nil || n == 0 {
		return audioProfile{}, err
	}
	rate := binary.LittleEndian.Uint16(data[:])
	if n != len(data) || !validSampleRate(uint32(rate)) || data[2] > 1 {
		return audioProfile{}, errors.New("device returned an invalid audio profile")
	}
	var channels [1]byte
	n, err = l.channels(channels[:])
	if err != nil {
		return audioProfile{}, err
	}
	if n == 0 {
		return audioProfile{rate: rate, ready: data[2] == 1, channels: 1}, nil
	}
	if n != len(channels) || (channels[0] != 1 && channels[0] != 2) {
		return audioProfile{}, errors.New("device returned an invalid channel count")
	}
	return audioProfile{rate: rate, ready: data[2] == 1, channels: channels[0], supportsChannels: true}, nil
}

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
	Channels   uint8  `json:"channels"`
	MTU        uint16 `json:"mtu"`
	Ready      bool   `json:"ready"`
}

func readStatus(l link, mode transport) (audioStatus, error) {
	if l == nil {
		return audioStatus{}, errNoConnection
	}
	var b [audioStatusSize]byte
	n, err := l.status(b[:])
	if err != nil {
		return audioStatus{}, fmt.Errorf("read device status: %w", err)
	}
	if n != len(b) {
		return audioStatus{}, fmt.Errorf("invalid audio status length: got %d bytes, want %d", n, len(b))
	}
	return decodeAudioStatus(b[:], mode)
}

func decodeAudioStatus(b []byte, mode transport) (audioStatus, error) {
	version := byte(5)
	if mode == usb {
		version = 6
	}
	if len(b) != audioStatusSize || b[0] != version || state(b[1]) > paused || b[3] > 3 {
		return audioStatus{}, fmt.Errorf("invalid audio status for protocol version %d", version)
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
	return min(486, int(s.MTU)-11) &^ 1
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
