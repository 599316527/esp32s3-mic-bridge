package main

import (
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

type downloadTestDevice struct {
	link
	used, total, received uint32
	commands              []byte
}

func (d *downloadTestDevice) storeStatus(data []byte) (int, error) {
	for i, value := range []uint32{storeSector * 2, d.used, d.received, d.total, 0} {
		binary.LittleEndian.PutUint32(data[i*4:], value)
	}
	return len(data), nil
}

func (d *downloadTestDevice) storeCommand(data []byte) error {
	d.commands = append(d.commands, data[0])
	switch data[0] {
	case storeReplace:
		d.used = 0
		fallthrough
	case storeBegin:
		d.total = binary.LittleEndian.Uint32(data[5:])
	case storeFinish:
		d.used += storeSector
		d.total, d.received = 0, 0
	}
	return nil
}

func (d *downloadTestDevice) write(frame []byte) error {
	d.received += binary.LittleEndian.Uint32(frame[8:])
	return nil
}

func TestDownloadOverwriteFullStorageAndAppendSubsequentFiles(t *testing.T) {
	wav := []byte("RIFF\x28\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x04\x00\x00\x00\x01\x00\x02\x00")
	file := filepath.Join(t.TempDir(), "audio.wav")
	if err := os.WriteFile(file, wav, 0600); err != nil {
		t.Fatal(err)
	}
	device := &downloadTestDevice{used: storeSector * 2}
	d := &daemon{target: target{Transport: usb}, link: device}
	req := request{Files: []string{file, file}, Rate: 16000, Channels: 1}
	if _, err := d.download(context.Background(), req); err == nil || len(device.commands) != 0 {
		t.Fatalf("append to full storage: err=%v, commands=%v", err, device.commands)
	}
	req.Overwrite = true
	report, err := d.download(context.Background(), req)
	if err != nil || report.Count != 2 || report.Used != storeSector*2 ||
		!slices.Equal(device.commands, []byte{storeReplace, storeFinish, storeBegin, storeFinish}) {
		t.Fatalf("overwrite: report=%+v, err=%v, commands=%v", report, err, device.commands)
	}
}
