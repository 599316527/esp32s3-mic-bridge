package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

type usbSession interface {
	link
	selectMode() error
}

func connectUSB(ctx context.Context, id string) (link, error) {
	device, err := openUSB(id)
	if err != nil {
		return nil, err
	}
	status, err := readStatus(device, usb)
	if err == nil && status.SampleRate == 48000 {
		return device, nil
	}
	if err == nil {
		err = device.selectMode()
	}
	device.close()
	if err != nil {
		return nil, fmt.Errorf("select 48 kHz USB mode: %w", err)
	}
	deadline, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for {
		if err := wait(deadline, 150*time.Millisecond); err != nil {
			return nil, fmt.Errorf("wait for 48 kHz USB device to return: %w", err)
		}
		device, err := openUSB(id)
		if errors.Is(err, errDeviceMissing) {
			continue
		}
		if err != nil {
			return nil, err
		}
		status, err := readStatus(device, usb)
		if err == nil && status.SampleRate == 48000 {
			return device, nil
		}
		device.close()
	}
}
