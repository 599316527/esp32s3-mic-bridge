package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"testing"
	"time"
)

func TestBluetoothStreamContinuesAfterPartialAcknowledgement(t *testing.T) {
	const frame = 486
	pcm := make([]byte, 60*frame+2)
	for i := range pcm {
		pcm[i] = byte(i)
	}
	initial := audioStatus{
		Session: 1, State: buffering, MTU: 517, Total: uint32(len(pcm)),
		Capacity: uint32(len(pcm)), Preload: uint32(len(pcm)),
	}
	l := &ackTestDevice{t: t, initial: initial, updates: make(chan audioStatus, 1)}
	d := &daemon{target: target{Transport: bt}, link: l}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	result, err := d.feedStream(ctx, bytes.NewReader(pcm), initial)
	if err != nil || result.State != done || !bytes.Equal(l.received, pcm) {
		t.Fatalf("stream result=%+v err=%v, received %d of %d bytes", result, err, len(l.received), len(pcm))
	}
	if l.reads != 1 {
		t.Fatalf("expected the playback command's status read only, got %d reads", l.reads)
	}
}

type ackTestDevice struct {
	link
	t        *testing.T
	initial  audioStatus
	updates  chan audioStatus
	received []byte
	acked    uint32
	reads    int
	played   bool
}

func (l *ackTestDevice) audioAcks() <-chan audioStatus { return l.updates }

func (l *ackTestDevice) write(packet []byte) error {
	l.t.Helper()
	le := binary.LittleEndian
	if len(packet) > 494 || le.Uint32(packet) != l.initial.Session || int(le.Uint32(packet[4:])) != len(l.received) {
		l.t.Fatalf("unexpected BLE packet at byte %d (size %d)", len(l.received), len(packet))
	}
	l.received = append(l.received, packet[8:]...)
	if uint32(len(l.received))-l.acked > 40*486 {
		l.t.Fatal("transmission exceeded the acknowledgement window")
	}
	switch uint32(len(l.received)) {
	case 40 * 486:
		l.ack(24 * 486)
	case l.initial.Total:
		l.ack(l.initial.Total)
	}
	return nil
}

func (l *ackTestDevice) ack(received uint32) {
	l.acked = received
	status := l.initial
	status.Received, status.Buffered = received, received
	l.updates <- status
}

func (l *ackTestDevice) command(command []byte) error {
	l.t.Helper()
	if command[0] != cmdPlay || l.acked != l.initial.Total {
		l.t.Fatal("playback started before the preload was acknowledged")
	}
	l.played = true
	return nil
}

func (l *ackTestDevice) status(b []byte) (int, error) {
	l.t.Helper()
	l.reads++
	if !l.played {
		l.t.Fatal("polled for acknowledged bytes while notifications were flowing")
	}
	b[0], b[1], b[39] = 5, byte(done), 1
	le := binary.LittleEndian
	le.PutUint32(b[4:], l.initial.Session)
	le.PutUint32(b[8:], l.initial.Total)
	le.PutUint32(b[12:], l.acked)
	le.PutUint32(b[16:], l.acked)
	le.PutUint32(b[24:], l.initial.Capacity)
	le.PutUint32(b[28:], l.initial.Preload)
	le.PutUint16(b[36:], l.initial.MTU)
	return len(b), nil
}
