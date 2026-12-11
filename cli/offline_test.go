package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"slices"
	"testing"
)

type offlineTestDevice struct {
	link
	names    []string
	deleted  []string
	revision uint32
}

func (d *offlineTestDevice) storeStatus(data []byte) (int, error) {
	binary.LittleEndian.PutUint32(data, 8*storeSector)
	binary.LittleEndian.PutUint32(data[4:], uint32(len(d.names))*storeSector)
	return len(data), nil
}

func (d *offlineTestDevice) storeSegments(sector uint16, data []byte) (int, error) {
	index := int(sector & 0x3fff)
	if sector>>14 != 3 || index >= len(d.names) {
		return 0, fmt.Errorf("unexpected segment request: %x", sector)
	}
	name := d.names[index]
	binary.LittleEndian.PutUint32(data, d.revision)
	binary.LittleEndian.PutUint32(data[4:], storeSector)
	binary.LittleEndian.PutUint32(data[8:], 1250)
	binary.LittleEndian.PutUint32(data[12:], storeOpus|2<<16|48000)
	data[16] = byte(len(name))
	copy(data[17:], name)
	return 17 + len(name), nil
}

func (d *offlineTestDevice) storeCommand(data []byte) error {
	offset := binary.LittleEndian.Uint32(data[1:])
	index := int(offset / storeSector)
	revision := binary.LittleEndian.Uint32(data[5:])
	if data[0] != storeDelete || revision != d.revision || offset%storeSector != 0 || index >= len(d.names) {
		return fmt.Errorf("unexpected delete: %x", data)
	}
	d.deleted = append(d.deleted, d.names[index])
	d.names = slices.Delete(d.names, index, index+1)
	d.revision++
	return nil
}

func TestOfflineListAndDelete(t *testing.T) {
	device := &offlineTestDevice{names: []string{"甲.wav", "乙.wav", "丙.wav", "丁.wav"}, revision: 7}
	d := &daemon{link: device, firmware: "0.3.0"}
	ctx := context.Background()

	report, err := d.offline(ctx, nil)
	if err != nil || len(report.Files) != 4 || report.Used != 4*storeSector {
		t.Fatalf("list: %+v, %v", report, err)
	}
	file := report.Files[2]
	if file.Name != "丙.wav" || file.Channels != 2 || file.Rate != 48000 || !file.Compressed || file.DurationMS != 1250 {
		t.Fatalf("metadata: %+v", file)
	}
	if _, err := d.offline(ctx, []int{2, 5}); err == nil || len(device.deleted) != 0 {
		t.Fatalf("invalid selection must fail before deleting: %v, %v", device.deleted, err)
	}
	preview, err := d.download(ctx, request{Plan: true, Indexes: []int{1, 3}})
	if err != nil || preview.Used != 2*storeSector || preview.Initial != 4*storeSector || preview.Deleted != 2 || len(device.deleted) != 0 {
		t.Fatalf("preview: report=%+v, deleted=%v, err=%v", preview, device.deleted, err)
	}
	report, err = d.offline(ctx, []int{1, 3})
	if err != nil || report.Deleted != 2 || report.Used != 2*storeSector ||
		!slices.Equal(device.deleted, []string{"丙.wav", "甲.wav"}) ||
		!slices.Equal(device.names, []string{"乙.wav", "丁.wav"}) {
		t.Fatalf("delete: report=%+v, remaining=%v, deleted=%v, err=%v", report, device.names, device.deleted, err)
	}
}
