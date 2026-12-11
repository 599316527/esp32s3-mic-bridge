package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"testing"
)

func TestOpusStreamInputResumesAtPacketBoundaryWithPriming(t *testing.T) {
	const packet, frames, preskip = 160, 6100, 312
	packed := make([]byte, 8+7*packet)
	binary.LittleEndian.PutUint32(packed, preskip)
	binary.LittleEndian.PutUint32(packed[4:], frames)
	for i := 8; i < len(packed); i++ {
		packed[i] = byte(i / packet)
	}
	const offset, total = 2400 * 4, frames * 4
	r, size, position := opusStreamInput(packed, 48000, 2, offset, total)
	data, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) != int(size) || len(data) != 8+5*packet ||
		binary.LittleEndian.Uint32(data) != (2400+preskip)%960 ||
		binary.LittleEndian.Uint32(data[4:]) != frames-2400 ||
		!bytes.Equal(data[8:], packed[8+2*packet:]) {
		t.Fatalf("invalid shortened Opus stream: size=%d, header=%x", size, data[:8])
	}
	if position(0) != offset || position(8+packet) != (3*960-preskip)*4 || position(size) != total {
		t.Fatal("Opus progress no longer maps to the original microphone timeline")
	}
}
