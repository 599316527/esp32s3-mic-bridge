package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	storeBegin   = 1
	storeFinish  = 2
	storeAbort   = 3
	storeData    = 4
	storeReplace = 5
	storeDelete  = 6
	storeSector  = 4096
	storeHeader  = 256
	storeNameMax = 64
	storeOpus    = 1 << 31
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
	Deleted   int
	Initial   uint32
}

type downloadTrack struct {
	Path      string `json:"path"`
	Rate      uint32 `json:"sampleRate,omitempty"`
	Channels  uint8  `json:"channels,omitempty"`
	Compress  bool   `json:"compress,omitempty"`
	StoreName bool   `json:"storeName,omitempty"`
}

type preparedTrack struct {
	path, name string
	format     uint32
	data       []byte
	shortened  bool
}

func (t preparedTrack) allocated() uint32 {
	return (uint32(len(t.data)) + storeHeader + storeSector - 1) &^ (storeSector - 1)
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

func firmwareAtLeast(version string, major, minor, patch int) bool {
	installed, valid := versionParts(version)
	return valid && slices.Compare(installed[:], []int{major, minor, patch}) >= 0
}

func (d *daemon) beginStorage() (link, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link == nil {
		return nil, errNoConnection
	}
	if d.writing || d.streamActive {
		return nil, errors.New("stop streaming or wait for the active storage operation")
	}
	d.writing = true
	return d.link, nil
}

func (d *daemon) endStorage() {
	d.mu.Lock()
	d.writing = false
	d.transfer = storageStatus{}
	d.mu.Unlock()
}

func (d *daemon) reportTransfer(capacity, used, total, received uint32) {
	d.mu.Lock()
	d.transfer = storageStatus{Capacity: capacity, Used: used, Total: total, Received: received}
	d.mu.Unlock()
}

func (d *daemon) download(ctx context.Context, req request) (downloadReport, error) {
	var report downloadReport
	tracks := req.Tracks
	for _, path := range req.Files {
		tracks = append(tracks, downloadTrack{path, req.Rate, req.Channels, req.Compress, req.StoreNames})
	}
	if len(tracks) == 0 && len(req.Indexes) == 0 {
		return report, errors.New("provide audio files or device file numbers to delete")
	}
	if req.Overwrite && len(req.Indexes) != 0 {
		return report, errors.New("choose --overwrite or --delete")
	}
	l, err := d.beginStorage()
	if err != nil {
		return report, err
	}
	defer d.endStorage()
	for _, track := range tracks {
		if track.Path == "" || (track.Rate != 0 && !validSampleRate(track.Rate)) || track.Channels > 2 {
			return report, fmt.Errorf("invalid offline format for %q", track.Path)
		}
		if track.Compress && !firmwareAtLeast(d.firmware, 0, 2, 14) {
			return report, errors.New("update the device firmware to store Opus audio")
		}
		if track.StoreName && !firmwareAtLeast(d.firmware, 0, 2, 15) {
			return report, errors.New("update the device firmware to save file names")
		}
	}

	status, err := readStore(l)
	if err != nil {
		return report, err
	}
	if status.Total != 0 {
		return report, errDownloading
	}
	report.Used, report.Capacity, report.Initial = status.Used, status.Capacity, status.Used
	baseUsed := status.Used
	if req.Overwrite {
		baseUsed = 0
	}
	var deleting offlineReport
	if len(req.Indexes) > 0 {
		if !firmwareAtLeast(d.firmware, 0, 2, 16) {
			return report, errors.New("update the device firmware to delete offline files")
		}
		deleting, err = editOfflineFiles(ctx, l, status, req.Indexes, true, nil)
		if err != nil {
			return report, err
		}
		baseUsed = deleting.Used
	}
	used := baseUsed
	var prepared []preparedTrack
	for _, track := range tracks {
		free := report.Capacity - used
		if free <= storeHeader {
			if len(prepared) == 0 {
				return report, errors.New("device storage is full")
			}
			break
		}
		if track.Rate == 0 {
			track.Rate = uint32(d.sampleRate)
		}
		if track.Channels == 0 {
			track.Channels = d.channels
		}
		audio, err := prepareDownload(ctx, track, free-storeHeader)
		if err != nil {
			return report, fmt.Errorf("%s: %w", track.Path, err)
		}
		used += audio.allocated()
		prepared = append(prepared, audio)
		if audio.shortened {
			break
		}
	}
	packetSize := 4084
	if d.Transport == bt && !req.Plan && len(prepared) > 0 {
		s, err := readStatus(l, bt)
		if err != nil {
			return report, err
		}
		packetSize = min(504, int(s.MTU)-8)
		if packetSize < 1 {
			return report, errors.New("Bluetooth connection is not ready for audio data")
		}
	}
	if len(req.Indexes) > 0 {
		if !req.Plan {
			current, err := readStore(l)
			if err != nil {
				return report, err
			}
			deleting, err = editOfflineFiles(ctx, l, current, req.Indexes, false, &deleting.revision)
			report.Used, report.Deleted = deleting.Used, deleting.Deleted
			if err != nil {
				return report, err
			}
		}
		report.Used, report.Deleted = deleting.Used, deleting.Deleted
	}
	for _, audio := range prepared {
		replace := req.Overwrite && report.Count == 0
		used := report.Used
		if replace {
			used = 0
		}
		if !req.Plan {
			err := writeDownload(ctx, d.Transport, l, audio, used, packetSize, replace, func(received uint32) {
				d.reportTransfer(report.Capacity, used, uint32(len(audio.data)), received)
			})
			if err != nil {
				return report, fmt.Errorf("%s: %w", audio.path, err)
			}
		}
		report.Count++
		report.Bytes += uint32(len(audio.data))
		report.Used = used + audio.allocated()
		if audio.shortened {
			report.Truncated = audio.path
		}
	}
	return report, nil
}

func storageFileName(path string) string {
	name := strings.ToValidUTF8(filepath.Base(path), "�")
	if len(name) <= storeNameMax {
		return name
	}
	ext := filepath.Ext(name)
	suffix := "…"
	if len(ext) < len(name) && len(ext)+len(suffix) <= storeNameMax {
		suffix += ext
	}
	budget := storeNameMax - len(suffix)
	for budget > 0 && !utf8.RuneStart(name[budget]) {
		budget--
	}
	return name[:budget] + suffix
}

func prepareDownload(ctx context.Context, track downloadTrack, limit uint32) (preparedTrack, error) {
	t := preparedTrack{path: track.Path}
	if track.StoreName {
		t.name = storageFileName(track.Path)
	}
	if track.Compress {
		if !validSampleRate(track.Rate) || (track.Channels != 1 && track.Channels != 2) {
			return t, errors.New("specify the Opus playback rate and channel count")
		}
		var err error
		t.format = storeOpus | track.Rate | uint32(track.Channels)<<16
		t.data, t.shortened, err = prepareOpus(ctx, track.Path, track.Channels, limit)
		return t, err
	}
	pcm, err := preparePCM(ctx, track.Path, track.Rate, track.Channels, limit)
	if err != nil {
		return t, err
	}
	defer pcm.Close()
	payload := min(pcm.bytes, limit)
	payload -= payload % uint32(pcm.channels*2)
	t.data = make([]byte, payload)
	t.shortened = payload < pcm.bytes
	t.format = pcm.rate | uint32(pcm.channels)<<16
	_, err = io.ReadFull(pcm, t.data)
	return t, err
}

func writeDownload(ctx context.Context, mode transport, l link, track preparedTrack,
	used uint32, packetSize int, replace bool, progress func(uint32)) error {
	payload := uint32(len(track.data))
	if err := ctx.Err(); err != nil {
		return err
	}
	if !replace {
		status, err := readStore(l)
		if err != nil {
			return err
		}
		if status.Used != used || status.Total != 0 {
			return errors.New("device storage changed before transfer")
		}
	}
	start := make([]byte, 9+len(track.name))
	start[0] = storeBegin
	if replace {
		start[0] = storeReplace
	}
	binary.LittleEndian.PutUint32(start[1:], track.format)
	binary.LittleEndian.PutUint32(start[5:], payload)
	copy(start[9:], track.name)
	if err := l.storeCommand(start); err != nil {
		return err
	}
	status, err := readStore(l)
	if err != nil {
		return errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	if status.Result != 0 || status.Total != payload {
		return errors.New("device rejected the download; stop streaming and check free space")
	}
	if status.Used != used {
		return errors.Join(errors.New("device storage changed during transfer"), l.storeCommand([]byte{storeAbort}))
	}
	progress(0)
	if err := writeStoredPCM(ctx, mode, l, bytes.NewReader(track.data), payload, packetSize, progress); err != nil {
		return errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	if err := l.storeCommand([]byte{storeFinish}); err != nil {
		return errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	status, err = readStore(l)
	if err != nil {
		return errors.Join(err, l.storeCommand([]byte{storeAbort}))
	}
	if status.Result != 0 || status.Total != 0 || status.Used != used+track.allocated() {
		return errors.Join(errors.New("device did not commit the audio file"), l.storeCommand([]byte{storeAbort}))
	}
	return nil
}

func writeStoredPCM(ctx context.Context, mode transport, l link, source io.Reader, total uint32, packetSize int,
	progress func(uint32)) error {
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
		progress(offset)
	}
	return nil
}
