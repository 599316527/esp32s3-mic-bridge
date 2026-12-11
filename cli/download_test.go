package main

import (
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

type downloadTestDevice struct {
	link
	used, total, received uint32
	commands              []byte
	names                 []string
	formats               []uint32
	data                  []byte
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
		d.formats = append(d.formats, binary.LittleEndian.Uint32(data[1:]))
		d.total = binary.LittleEndian.Uint32(data[5:])
		d.names = append(d.names, string(data[9:]))
	case storeFinish:
		d.used += (d.total + storeHeader + storeSector - 1) &^ (storeSector - 1)
		d.total, d.received = 0, 0
	}
	return nil
}

func (d *downloadTestDevice) write(frame []byte) error {
	size := binary.LittleEndian.Uint32(frame[8:])
	d.received += size
	d.data = append(d.data, frame[12:12+size]...)
	return nil
}

func TestDownloadCompressedAndPreview(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("FFmpeg required for the Opus integration test")
	}
	wav := append([]byte("RIFF\x28\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x04\x00\x00\x00"), make([]byte, 16000*2*2)...)
	binary.LittleEndian.PutUint32(wav[4:], uint32(len(wav)-8))
	binary.LittleEndian.PutUint32(wav[40:], uint32(len(wav)-44))
	path := filepath.Join(t.TempDir(), "speech.wav")
	if err := os.WriteFile(path, wav, 0600); err != nil {
		t.Fatal(err)
	}
	device := &downloadTestDevice{used: storeSector}
	server := &daemon{target: target{Transport: usb}, link: device, firmware: "0.3.0", sampleRate: 24000, channels: 2}
	request := request{Files: []string{path}, Compress: true, StoreNames: true, Plan: true}
	preview, err := server.download(context.Background(), request)
	if err != nil || preview.Truncated != path || preview.Initial != storeSector || preview.Used != 2*storeSector ||
		len(device.commands) != 0 {
		t.Fatalf("preview: report=%+v, err=%v, commands=%v", preview, err, device.commands)
	}
	request.Plan = false
	report, err := server.download(context.Background(), request)
	if err != nil || report != preview || len(device.data) != int(report.Bytes) ||
		!slices.Equal(device.formats, []uint32{storeOpus | 2<<16 | 24000}) {
		t.Fatalf("transfer: report=%+v, err=%v, formats=%v", report, err, device.formats)
	}
	priming := binary.LittleEndian.Uint32(device.data)
	frames := binary.LittleEndian.Uint32(device.data[4:])
	encoded := device.data[8:]
	if len(encoded)%160 != 0 || priming >= 960 || frames == 0 || frames+priming != uint32(len(encoded)/160*960) {
		t.Fatalf("invalid firmware Opus layout: %d packets, priming=%d, frames=%d", len(encoded)/160, priming, frames)
	}
}

func TestDownloadOverwriteFullStorageAndAppendSubsequentFiles(t *testing.T) {
	wav := []byte("RIFF\x28\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x04\x00\x00\x00\x01\x00\x02\x00")
	file := filepath.Join(t.TempDir(), strings.Repeat("录音", 16)+".wav")
	if err := os.WriteFile(file, wav, 0600); err != nil {
		t.Fatal(err)
	}
	stereo := filepath.Join(filepath.Dir(file), "stereo.wav")
	binary.LittleEndian.PutUint16(wav[22:], 2)
	binary.LittleEndian.PutUint32(wav[24:], 48000)
	binary.LittleEndian.PutUint32(wav[28:], 192000)
	binary.LittleEndian.PutUint16(wav[32:], 4)
	if err := os.WriteFile(stereo, wav, 0600); err != nil {
		t.Fatal(err)
	}
	device := &downloadTestDevice{used: storeSector * 2}
	d := &daemon{target: target{Transport: usb}, link: device, firmware: "0.3.0"}
	req := request{Files: []string{file, stereo}, StoreNames: true}
	if _, err := d.download(context.Background(), req); err == nil || len(device.commands) != 0 {
		t.Fatalf("append to full storage: err=%v, commands=%v", err, device.commands)
	}
	req.Overwrite = true
	report, err := d.download(context.Background(), req)
	if err != nil || report.Count != 2 || report.Used != storeSector*2 ||
		!slices.Equal(device.commands, []byte{storeReplace, storeFinish, storeBegin, storeFinish}) {
		t.Fatalf("overwrite: report=%+v, err=%v, commands=%v", report, err, device.commands)
	}
	name := device.names[0]
	if name == "" || len(name) > storeNameMax || !utf8.ValidString(name) || !strings.HasSuffix(name, "….wav") ||
		device.names[1] != "stereo.wav" {
		t.Fatalf("invalid stored filenames %q", device.names)
	}
	if !slices.Equal(device.formats, []uint32{1<<16 | 16000, 2<<16 | 48000}) {
		t.Fatalf("invalid stored formats %x", device.formats)
	}
}
