package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
)

type wavPCM struct {
	bytes    uint32
	rate     uint32
	channels uint8
}

func seekWAV(file *os.File, requiredRate uint32, requiredChannels uint8) (wavPCM, error) {
	var pcm wavPCM
	info, err := file.Stat()
	if err != nil {
		return pcm, err
	}
	if !info.Mode().IsRegular() {
		return pcm, errors.New("audio input must be a regular WAV file")
	}
	var header [12]byte
	if _, err := io.ReadFull(file, header[:]); err != nil {
		return pcm, fmt.Errorf("read WAV header: %w", err)
	}
	if string(header[:4]) != "RIFF" || string(header[8:]) != "WAVE" {
		return pcm, errors.New("expected a RIFF WAV file")
	}
	le := binary.LittleEndian
	limit := int64(le.Uint32(header[4:])) + 8
	if limit > info.Size() {
		return pcm, errors.New("WAV file is truncated")
	}
	for offset := int64(12); offset+8 <= limit; {
		if _, err := io.ReadFull(file, header[:8]); err != nil {
			return pcm, fmt.Errorf("read WAV chunk: %w", err)
		}
		size := le.Uint32(header[4:])
		start := offset + 8
		offset = start + int64(size) + int64(size&1)
		if offset > limit {
			return pcm, errors.New("WAV chunk exceeds the RIFF size")
		}
		switch string(header[:4]) {
		case "fmt ":
			var format [16]byte
			if size < uint32(len(format)) {
				return pcm, errors.New("WAV format chunk is truncated")
			}
			if _, err := io.ReadFull(file, format[:]); err != nil {
				return pcm, fmt.Errorf("read WAV format: %w", err)
			}
			channels, rate := le.Uint16(format[2:]), le.Uint32(format[4:])
			if le.Uint16(format[0:]) != 1 || (channels != 1 && channels != 2) || le.Uint16(format[12:]) != channels*2 ||
				le.Uint16(format[14:]) != 16 || !validSampleRate(rate) {
				return pcm, errors.New("expected a PCM16 WAV at 16, 24, 32, or 48 kHz with one or two channels")
			}
			if requiredRate != 0 && rate != requiredRate {
				return pcm, fmt.Errorf("expected a %d Hz PCM16 WAV file, got %d Hz", requiredRate, rate)
			}
			if requiredChannels != 0 && channels != uint16(requiredChannels) {
				return pcm, fmt.Errorf("expected a %d-channel PCM16 WAV file, got %d channels", requiredChannels, channels)
			}
			pcm.rate, pcm.channels = rate, uint8(channels)
		case "data":
			if pcm.rate == 0 || size == 0 || size%uint32(pcm.channels*2) != 0 || size > math.MaxInt32 {
				return pcm, errors.New("invalid WAV data or missing format chunk")
			}
			pcm.bytes = size
			return pcm, nil
		}
		if _, err := file.Seek(offset, io.SeekStart); err != nil {
			return pcm, fmt.Errorf("skip WAV chunk: %w", err)
		}
	}
	return pcm, errors.New("WAV data chunk is missing")
}
