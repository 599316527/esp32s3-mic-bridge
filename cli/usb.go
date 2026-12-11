package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

type usbSession interface {
	link
	preferredRate() uint16
	selectMode() error
	releaseStreamLink() error
}

func connectUSB(ctx context.Context, id string, expected audioProfile) (link, error) {
	if expected.rate != 0 {
		return waitUSBProfile(ctx, id, expected)
	}
	device, err := openUSB(id)
	if err != nil {
		return nil, err
	}
	rate := device.preferredRate()
	profile, err := readUSBProfile(device)
	if err == nil && profile.ready {
		return device, nil
	}
	if err != nil {
		device.close()
		return nil, err
	}
	if rate == 16000 {
		_, err = readStore(device)
	}
	if rate != 16000 || err == nil {
		err = device.selectMode()
	} else if errors.Is(err, errStorageUnsupported) {
		err = nil
	}
	device.close()
	if err != nil {
		return nil, fmt.Errorf("select USB mode: %w", err)
	}
	return waitUSBProfile(ctx, id, profile)
}

func readUSBProfile(device usbSession) (audioProfile, error) {
	profile, err := readProfile(device)
	if err != nil || profile.rate != 0 {
		return profile, err
	}
	status, err := readStatus(device, usb)
	rate := device.preferredRate()
	return audioProfile{rate: rate, ready: status.SampleRate == rate, channels: 1}, err
}

func waitUSBProfile(ctx context.Context, id string, expected audioProfile) (link, error) {
	deadline, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var last error
	for {
		if err := wait(deadline, 150*time.Millisecond); err != nil {
			return nil, fmt.Errorf("wait for %d Hz, %d-channel USB microphone: %w", expected.rate, expected.channels, errors.Join(err, last))
		}
		device, err := openUSB(id)
		if err != nil {
			last = err
			continue
		}
		profile, err := readUSBProfile(device)
		if err == nil && profile.ready && profile.rate == expected.rate && profile.channels == expected.channels {
			return device, nil
		}
		last = err
		device.close()
	}
}
