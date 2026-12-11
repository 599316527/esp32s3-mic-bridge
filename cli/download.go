package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"time"
)

const (
	storeBegin   = 1
	storeFinish  = 2
	storeAbort   = 3
	storeData    = 4
	storeReplace = 5
	storeSector  = 4096
	storeHeader  = 256
)

var errStorageUnsupported = errors.New("update the device firmware to download audio")
var errDownloading = errors.New("audio is being written to the device")

type storageStatus struct {
	Capacity uint32
	Used     uint32
	Received uint32
	Total    uint32
	Result   uint32
}

type downloadReport struct {
	Count     int
	Bytes     uint32
	Used      uint32
	Capacity  uint32
	Truncated string
}

func readStore(l link) (storageStatus, error) {
	var data [20]byte
	n, err := l.storeStatus(data[:])
	if err != nil {
		return storageStatus{}, err
	}
	le := binary.LittleEndian
	status := storageStatus{le.Uint32(data[0:]), le.Uint32(data[4:]), le.Uint32(data[8:]),
		le.Uint32(data[12:]), le.Uint32(data[16:])}
	if n == 0 || status.Capacity == 0 {
		return storageStatus{}, errStorageUnsupported
	}
	if n != len(data) || status.Capacity%storeSector != 0 || status.Used%storeSector != 0 ||
		status.Used > status.Capacity || status.Total > status.Capacity-status.Used ||
		status.Received > status.Total || status.Result > 3 {
		return storageStatus{}, errors.New("invalid device storage status")
	}
	return status, nil
}

func (d *daemon) download(ctx context.Context, req request) (downloadReport, error) {
	var report downloadReport
	if !validSampleRate(req.Rate) || (req.Channels != 1 && req.Channels != 2) || len(req.Files) == 0 {
		return report, errors.New("provide WAV files, sample rate, and channel count")
	}
	d.mu.Lock()
	if d.link == nil {
		d.mu.Unlock()
		return report, errNoConnection
	}
	if d.writing || d.streamActive {
		d.mu.Unlock()
		return report, errors.New("stop streaming or wait for the active download")
	}
	d.writing = true
	l := d.link
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.writing = false
		d.mu.Unlock()
	}()

	status, err := readStore(l)
	if err != nil {
		return report, err
	}
	report.Used, report.Capacity = status.Used, status.Capacity
	packetSize := 4084
	if d.Transport == bt {
		s, err := readStatus(l, bt)
		if err != nil {
			return report, err
		}
		packetSize = min(504, int(s.MTU)-8)
		if packetSize < 1 {
			return report, errors.New("Bluetooth connection is not ready for audio data")
		}
	}
	for _, path := range req.Files {
		replace := req.Overwrite && report.Count == 0
		used := report.Used
		if replace {
			used = 0
		}
		free := report.Capacity - used
		if free <= storeHeader {
			if report.Count == 0 {
				return report, errors.New("device storage is full")
			}
			break
		}
		written, truncated, err := downloadFile(ctx, d.Transport, l, path, req.Rate, req.Channels, free, packetSize, replace)
		if err != nil {
			return report, fmt.Errorf("%s: %w", path, err)
		}
		report.Count++
		report.Bytes += written
		report.Used = used + ((written + storeHeader + storeSector - 1) &^ (storeSector - 1))
		if truncated {
			report.Truncated = path
			break
		}
	}
	return report, nil
}

func downloadFile(ctx context.Context, mode transport, l link, path string, rate uint32, channels uint8,
	free uint32, packetSize int, replace bool) (uint32, bool, error) {
	f, err := openAudio(path)
	if err != nil {
		return 0, false, err
	}
	defer f.Close()
	size, err := seekPCM(f, uint16(rate), channels)
	if err != nil {
		return 0, false, err
	}
	payload := min(size, free-storeHeader)
	payload -= payload % uint32(channels*2)
	var start [9]byte
	start[0] = storeBegin
	if replace {
		start[0] = storeReplace
	}
	binary.LittleEndian.PutUint32(start[1:], rate|uint32(channels)<<16)
	binary.LittleEndian.PutUint32(start[5:], payload)
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}
	if err := l.storeCommand(start[:]); err != nil {
		return 0, false, err
	}
	status, err := readStore(l)
	if err != nil {
		return 0, false, errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	if status.Result != 0 || status.Total != payload {
		return 0, false, errors.New("device rejected the download; stop streaming and check free space")
	}
	if replace && status.Used != 0 {
		return 0, false, errors.Join(errors.New("device did not start overwriting audio"), l.storeCommand([]byte{storeAbort}))
	}
	initialUsed := status.Used
	if err := writeStoredPCM(ctx, mode, l, f, payload, packetSize); err != nil {
		return 0, false, errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	if err := l.storeCommand([]byte{storeFinish}); err != nil {
		return 0, false, errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	status, err = readStore(l)
	if err != nil {
		return 0, false, errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	allocated := (payload + storeHeader + storeSector - 1) &^ (storeSector - 1)
	if status.Result != 0 || status.Total != 0 || status.Used != initialUsed+allocated {
		return 0, false, errors.Join(errors.New("device did not commit the audio file"), l.storeCommand([]byte{storeAbort}))
	}
	return payload, payload < size, nil
}

func writeStoredPCM(ctx context.Context, mode transport, l link, source io.Reader, total uint32, packetSize int) error {
	packet := make([]byte, packetSize+5)
	packet[0] = storeData
	for offset := uint32(0); offset < total; {
		if err := ctx.Err(); err != nil {
			return err
		}
		size := min(uint32(packetSize), total-offset)
		pcm := packet[5 : 5+size]
		if _, err := io.ReadFull(source, pcm); err != nil {
			return err
		}
		if mode == bt {
			binary.LittleEndian.PutUint32(packet[1:], offset)
			if err := l.storeCommand(packet[:5+size]); err != nil {
				return err
			}
		} else {
			if err := writeFrame(l, usb, math.MaxUint32, offset, pcm); err != nil {
				return err
			}
			deadline := time.Now().Add(3 * time.Second)
			for {
				status, err := readStore(l)
				if err != nil {
					return err
				}
				if status.Result != 0 || status.Total != total || status.Received > offset+size {
					return errors.New("device rejected stored PCM data")
				}
				if status.Received == offset+size {
					break
				}
				if time.Now().After(deadline) {
					return errors.New("device did not acknowledge stored PCM data")
				}
				if err := wait(ctx, 10*time.Millisecond); err != nil {
					return err
				}
			}
		}
		offset += size
	}
	return nil
}
