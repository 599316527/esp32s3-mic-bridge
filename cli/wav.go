package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
)

func seekPCM(file *os.File, sampleRate uint16, channels uint8) (uint32, error) {
	info, err := file.Stat()
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("audio input must be a regular WAV file")
	}
	var header [12]byte
	if _, err := io.ReadFull(file, header[:]); err != nil {
		return 0, fmt.Errorf("read WAV header: %w", err)
	}
	if string(header[:4]) != "RIFF" || string(header[8:]) != "WAVE" {
		return 0, errors.New("expected a RIFF WAV file")
	}
	le := binary.LittleEndian
	limit := int64(le.Uint32(header[4:])) + 8
	if limit > info.Size() {
		return 0, errors.New("WAV file is truncated")
	}
	var formatOK bool
	frameBytes := uint16(channels) * 2
	for offset := int64(12); offset+8 <= limit; {
		if _, err := io.ReadFull(file, header[:8]); err != nil {
			return 0, fmt.Errorf("read WAV chunk: %w", err)
		}
		size := le.Uint32(header[4:])
		start := offset + 8
		offset = start + int64(size) + int64(size&1)
		if offset > limit {
			return 0, errors.New("WAV chunk exceeds the RIFF size")
		}
		switch string(header[:4]) {
		case "fmt ":
			var format [16]byte
			if size < uint32(len(format)) {
				return 0, errors.New("WAV format chunk is truncated")
			}
			if _, err := io.ReadFull(file, format[:]); err != nil {
				return 0, fmt.Errorf("read WAV format: %w", err)
			}
			if le.Uint16(format[0:]) != 1 || le.Uint16(format[2:]) != uint16(channels) || le.Uint16(format[12:]) != frameBytes ||
				le.Uint16(format[14:]) != 16 || le.Uint32(format[4:]) != uint32(sampleRate) {
				return 0, fmt.Errorf("expected a %d Hz, %d-channel PCM16 WAV file", sampleRate, channels)
			}
			formatOK = true
		case "data":
			if !formatOK || size == 0 || size%uint32(frameBytes) != 0 || size > math.MaxInt32 {
				return 0, errors.New("invalid WAV data or missing format chunk")
			}
			return size, nil
		}
		if _, err := file.Seek(offset, io.SeekStart); err != nil {
			return 0, fmt.Errorf("skip WAV chunk: %w", err)
		}
	}
	return 0, errors.New("WAV data chunk is missing")
}
