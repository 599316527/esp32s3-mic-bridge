package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
)

type pcmInput struct {
	*os.File
	wavPCM
	start     int64
	temporary bool
}

func (p pcmInput) Close() error {
	err := p.File.Close()
	if p.temporary {
		err = errors.Join(err, os.Remove(p.Name()))
	}
	return err
}

func preparePCM(ctx context.Context, path string, rate uint32, channels uint8, limit uint32) (pcmInput, error) {
	file, err := openAudio(path)
	if err != nil {
		return pcmInput{}, err
	}
	if wav, err := seekWAV(file, rate, channels); err == nil {
		start, err := file.Seek(0, io.SeekCurrent)
		if err != nil {
			return pcmInput{}, errors.Join(err, file.Close())
		}
		return pcmInput{File: file, wavPCM: wav, start: start}, nil
	}
	if wav, err := probeWAV(file); err == nil {
		if rate == 0 {
			rate = wav.rate
		}
		if channels == 0 {
			channels = wav.channels
		}
	}
	if err := file.Close(); err != nil {
		return pcmInput{}, err
	}
	if !validSampleRate(rate) || (channels != 1 && channels != 2) {
		return pcmInput{}, errors.New("specify a sample rate and channel count for this audio file")
	}
	temp, err := os.CreateTemp("", "micbridge-pcm-*")
	if err != nil {
		return pcmInput{}, err
	}
	pcm := pcmInput{File: temp, wavPCM: wavPCM{rate: rate, channels: channels}, temporary: true}
	limit = min(limit, math.MaxInt32)
	frame := uint32(channels) * 2
	frames := uint64(limit/frame) + 1
	err = transcode(ctx, path, rate, channels, frames, temp, "-c:a", "pcm_s16le", "-f", "s16le")
	if err == nil {
		var size int64
		size, err = temp.Seek(0, io.SeekEnd)
		if err == nil {
			if size <= 0 || size > math.MaxInt32 || size%int64(frame) != 0 {
				err = errors.New("invalid or oversized PCM audio")
			} else {
				pcm.bytes = uint32(size)
				_, err = temp.Seek(0, io.SeekStart)
			}
		}
	}
	if err != nil {
		return pcmInput{}, errors.Join(err, pcm.Close())
	}
	return pcm, nil
}

func probeWAV(f *os.File) (wavPCM, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return wavPCM{}, err
	}
	return seekWAV(f, 0, 0)
}

func transcode(ctx context.Context, path string, rate uint32, channels uint8, maxFrames uint64, output io.Writer, codec ...string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("audio input must be a regular file")
	}
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		return errors.New("install FFmpeg and add it to PATH to convert or compress audio")
	}
	micros := (maxFrames*1000000 + uint64(rate) - 1) / uint64(rate)
	args := []string{"-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", path,
		"-map", "0:a:0", "-map_metadata", "-1", "-ar", strconv.Itoa(int(rate)), "-ac", strconv.Itoa(int(channels)),
		"-t", fmt.Sprintf("%d.%06d", micros/1000000, micros%1000000)}
	args = append(args, codec...)
	cmd := exec.CommandContext(ctx, ffmpeg, append(args, "pipe:1")...)
	var stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = output, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("FFmpeg: %w: %s", err, bytes.TrimSpace(stderr.Bytes()))
	}
	return nil
}

func prepareOpus(ctx context.Context, path string, channels uint8, limit uint32) ([]byte, bool, error) {
	packet := 80 * int(channels)
	maxPackets := (int(limit) - 8) / packet
	if maxPackets < 1 {
		return nil, false, errors.New("insufficient space for Opus audio")
	}
	var ogg bytes.Buffer
	if err := transcode(ctx, path, 48000, channels, uint64(maxPackets+1)*960, &ogg,
		"-c:a", "libopus", "-b:a", strconv.Itoa(32000*int(channels)), "-vbr", "off",
		"-frame_duration", "20", "-f", "opus"); err != nil {
		return nil, false, err
	}
	return packOpus(ogg.Bytes(), channels, maxPackets)
}

func packOpus(ogg []byte, channels uint8, maxPackets int) ([]byte, bool, error) {
	le := binary.LittleEndian
	invalid := errors.New("invalid Opus stream from FFmpeg")
	payload := make([]byte, 8, max(8, min(len(ogg), 8+maxPackets*80*int(channels))))
	var packet []byte
	var packets, preSkip int
	var end uint64
	for len(ogg) != 0 {
		if len(ogg) < 27 || string(ogg[:4]) != "OggS" || ogg[4] != 0 {
			return nil, false, invalid
		}
		page := ogg[:27]
		laces := int(page[26])
		if len(ogg) < 27+laces {
			return nil, false, invalid
		}
		sizes := ogg[27 : 27+laces]
		ogg = ogg[27+laces:]
		for _, size := range sizes {
			n := int(size)
			if n > len(ogg) {
				return nil, false, invalid
			}
			packet = append(packet, ogg[:n]...)
			ogg = ogg[n:]
			if size == 255 {
				continue
			}
			switch packets {
			case 0:
				if len(packet) != 19 || string(packet[:8]) != "OpusHead" || packet[9] != channels {
					return nil, false, invalid
				}
				preSkip = int(le.Uint16(packet[10:]))
			case 1:
				if !bytes.HasPrefix(packet, []byte("OpusTags")) {
					return nil, false, invalid
				}
			default:
				if len(packet) != 80*int(channels) {
					return nil, false, invalid
				}
				if packets-2 < maxPackets {
					payload = append(payload, packet...)
				}
			}
			packets++
			packet = packet[:0]
		}
		if page[5]&4 != 0 {
			if len(ogg) != 0 || len(packet) != 0 {
				return nil, false, invalid
			}
			end = le.Uint64(page[6:])
		}
	}
	count := packets - 2
	if count < 1 || preSkip >= 960 || end <= uint64(preSkip) || end > uint64(count*960) || end <= uint64((count-1)*960) {
		return nil, false, invalid
	}
	frames := min(end, uint64(maxPackets*960)) - uint64(preSkip)
	le.PutUint32(payload, uint32(preSkip))
	le.PutUint32(payload[4:], uint32(frames))
	return payload, count > maxPackets, nil
}
