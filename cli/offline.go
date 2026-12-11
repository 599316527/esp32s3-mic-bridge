package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"unicode/utf8"
)

type offlineFile struct {
	Name       string `json:"name,omitempty"`
	Bytes      uint32 `json:"bytes"`
	DurationMS uint32 `json:"durationMs"`
	Rate       uint32 `json:"sampleRate"`
	Channels   uint8  `json:"channels"`
	Compressed bool   `json:"compressed"`
	offset     uint32
}

type offlineReport struct {
	Files    []offlineFile `json:"files,omitempty"`
	Used     uint32        `json:"used"`
	Capacity uint32        `json:"capacity"`
	Deleted  int           `json:"deleted"`
	revision uint32
}

func readOfflineFiles(ctx context.Context, l link, used uint32) ([]offlineFile, uint32, error) {
	const formats = 0xc000
	const recordSize = 13
	var data [128]byte
	var files []offlineFile
	var revision uint32
	invalid := errors.New("invalid offline file list")
	le := binary.LittleEndian
	for offset := uint32(0); offset < used; {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		n, err := l.storeSegments(uint16(offset/storeSector)|formats, data[:])
		if err != nil {
			return nil, 0, err
		}
		if n < 4+recordSize || n > len(data) {
			return nil, 0, invalid
		}
		current := le.Uint32(data[:])
		if offset != 0 && current != revision {
			return nil, 0, errors.New("offline storage changed while reading the file list")
		}
		revision = current
		for page := data[4:n]; len(page) != 0; {
			if len(page) < recordSize {
				return nil, 0, invalid
			}
			size, duration, format := le.Uint32(page), le.Uint32(page[4:]), le.Uint32(page[8:])
			length := int(page[12])
			rate, channels := format&0xffff, (format&^storeOpus)>>16
			if size == 0 || size%storeSector != 0 || size > used-offset ||
				!validSampleRate(rate) || (channels != 1 && channels != 2) ||
				length > storeNameMax || length > len(page)-recordSize {
				return nil, 0, invalid
			}
			name := page[recordSize : recordSize+length]
			if !utf8.Valid(name) {
				return nil, 0, invalid
			}
			files = append(files, offlineFile{Name: string(name), Bytes: size, DurationMS: duration,
				Rate: rate, Channels: uint8(channels), Compressed: format&storeOpus != 0, offset: offset})
			offset += size
			page = page[recordSize+length:]
		}
	}
	return files, revision, nil
}

func (d *daemon) offline(ctx context.Context, indexes []int) (offlineReport, error) {
	l, err := d.beginStorage()
	if err != nil {
		return offlineReport{}, err
	}
	defer d.endStorage()
	if !firmwareAtLeast(d.firmware, 0, 2, 16) {
		return offlineReport{}, errors.New("update the device firmware to manage offline files")
	}
	status, err := readStore(l)
	if err != nil {
		return offlineReport{}, err
	}
	return editOfflineFiles(ctx, l, status, indexes, false, nil)
}

func editOfflineFiles(ctx context.Context, l link, status storageStatus, indexes []int, plan bool, expectedRevision *uint32) (offlineReport, error) {
	report := offlineReport{Used: status.Used, Capacity: status.Capacity}
	if status.Total != 0 {
		return report, errDownloading
	}
	files, revision, err := readOfflineFiles(ctx, l, status.Used)
	if err != nil {
		return report, err
	}
	report.revision = revision
	if expectedRevision != nil && *expectedRevision != revision {
		return report, errors.New("offline storage changed while planning; refresh the file list")
	}
	if len(indexes) == 0 {
		report.Files = files
		return report, nil
	}
	slices.Sort(indexes)
	for i, index := range indexes {
		if index < 1 || index > len(files) {
			return report, fmt.Errorf("offline file number %d is out of range", index)
		}
		if i > 0 && index == indexes[i-1] {
			return report, fmt.Errorf("offline file number %d was specified twice", index)
		}
	}
	for i := len(indexes) - 1; i >= 0; i-- {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		index := indexes[i]
		file := files[index-1]
		if plan {
			report.Used -= file.Bytes
			report.Deleted++
			continue
		}
		var command [9]byte
		command[0] = storeDelete
		binary.LittleEndian.PutUint32(command[1:5], file.offset)
		binary.LittleEndian.PutUint32(command[5:], revision)
		if err := l.storeCommand(command[:]); err != nil {
			return report, fmt.Errorf("delete offline file %d: %w", index, err)
		}
		deleted, err := readStore(l)
		if err != nil {
			return report, fmt.Errorf("verify deletion of offline file %d: %w", index, err)
		}
		if deleted.Result != 0 || deleted.Used != report.Used-file.Bytes {
			return report, fmt.Errorf("device did not delete offline file %d; run micbridge offline list to refresh", index)
		}
		revision++
		report.Used = deleted.Used
		report.Deleted++
	}
	return report, nil
}
