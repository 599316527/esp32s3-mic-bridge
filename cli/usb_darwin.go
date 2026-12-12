package main

/*
#cgo LDFLAGS: -framework IOKit -framework CoreFoundation
#cgo LDFLAGS: -Wl,-sectcreate,__TEXT,__info_plist,${SRCDIR}/Info.plist
#include "usb_darwin.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"time"
	"unsafe"
)

type usbDevice struct {
	target
	registryID C.uint64_t
	rate       uint16
}

type usbLink struct {
	handle C.bridge_usb_link
	rate   uint16
}

type usbError C.IOReturn

func (e usbError) Error() string {
	if C.IOReturn(e) == C.kIOReturnExclusiveAccess {
		return "USB interface is in use. Disconnect it in the browser or another application and retry"
	}
	return fmt.Sprintf("macOS USB error 0x%08x", uint32(e))
}

func listUSB() ([]usbDevice, error) {
	var iterator C.io_iterator_t
	if code := C.bridge_usb_list(&iterator); code != 0 {
		return nil, fmt.Errorf("list USB devices: %w", usbError(code))
	}
	defer C.IOObjectRelease(iterator)
	var devices []usbDevice
	var entry C.bridge_usb_device
	for C.bridge_usb_next(iterator, &entry) != 0 {
		devices = append(devices, usbDevice{
			target:     target{Transport: usb, ID: C.GoString(&entry.serial[0]), Name: C.GoString(&entry.name[0])},
			registryID: entry.registry_id,
			rate:       uint16(entry.sample_rate),
		})
	}
	return devices, nil
}

func openUSB(id string) (usbSession, error) {
	devices, err := listUSB()
	if err != nil {
		return nil, err
	}
	for _, device := range devices {
		if device.ID == id {
			link := &usbLink{rate: device.rate}
			if code := C.bridge_usb_open(device.registryID, &link.handle); code != 0 {
				return nil, fmt.Errorf("claim MicBridge USB interface: %w", usbError(code))
			}
			return link, nil
		}
	}
	return nil, fmt.Errorf("USB device %s: %w", id, errDeviceMissing)
}

func (l *usbLink) preferredRate() uint16 { return l.rate }

func (l *usbLink) selectMode() error {
	_, err := l.control(0x41, 0x43, nil)
	return err
}

func (l *usbLink) control(kind, request byte, data []byte) (int, error) {
	return l.controlValue(kind, request, 0, data)
}

func (l *usbLink) controlValue(kind, request byte, value uint16, data []byte) (int, error) {
	var actual C.UInt32
	for attempt := 0; ; attempt++ {
		code := C.bridge_usb_control(&l.handle, C.UInt8(kind), C.UInt8(request), C.UInt16(value),
			unsafe.Pointer(unsafe.SliceData(data)), C.UInt16(len(data)), &actual)
		if code == 0 {
			return int(actual), nil
		}
		if kind != 0xc1 || code != C.kIOReturnAborted || attempt == 3 {
			return 0, usbError(code)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (l *usbLink) status(buf []byte) (int, error) { return l.control(0xc1, 0x40, buf) }

func (l *usbLink) version(buf []byte) (int, error) {
	return l.readOptional(0x44, buf)
}

func (l *usbLink) profile(buf []byte) (int, error) { return l.readOptional(0x48, buf) }

func (l *usbLink) channels(buf []byte) (int, error) { return l.readOptional(0x49, buf) }

func (l *usbLink) storeStatus(buf []byte) (int, error) { return l.readOptional(0x4a, buf) }

func (l *usbLink) storeSegments(sector uint16, buf []byte) (int, error) {
	return l.controlValue(0xc1, 0x4b, sector, buf)
}

func (l *usbLink) storeCommand(data []byte) error {
	n, err := l.control(0x41, 0x4a, data)
	if err == nil && n != len(data) {
		return fmt.Errorf("short USB storage command: %d of %d bytes", n, len(data))
	}
	return err
}

func (l *usbLink) releaseStreamLink() error {
	_, err := l.control(0x41, 0x47, nil)
	return err
}

func (l *usbLink) readName(buf []byte) (int, error) { return l.readOptional(0x45, buf) }

func (l *usbLink) restart() error {
	var supported [1]byte
	n, err := l.readOptional(0x46, supported[:])
	if err != nil {
		return err
	}
	if n != 1 || supported[0] != 1 {
		return errRestartUnsupported
	}
	_, err = l.control(0x41, 0x46, nil)
	return err
}

func (l *usbLink) streamRequest() (byte, bool, error) {
	var value [1]byte
	n, err := l.readOptional(0x47, value[:])
	return value[0], n == 1, err
}

func (l *usbLink) nextTrackRequest() (byte, bool, error) {
	var value [1]byte
	n, err := l.readOptional(0x4c, value[:])
	return value[0], n == 1, err
}

func (l *usbLink) writeName(data []byte) error {
	n, err := l.control(0x41, 0x45, data)
	if err == nil && n != len(data) {
		return fmt.Errorf("short USB name write: %d of %d bytes", n, len(data))
	}
	return err
}

func (l *usbLink) readOptional(request byte, buf []byte) (int, error) {
	n, err := l.control(0xc1, request, buf)
	if errors.Is(err, usbError(C.kIOUSBPipeStalled)) {
		return 0, nil
	}
	return n, err
}

func (l *usbLink) command(data []byte) error {
	n, err := l.control(0x41, 0x41, data)
	if err == nil && n != len(data) {
		return fmt.Errorf("short USB command: %d of %d bytes", n, len(data))
	}
	return err
}

func (l *usbLink) write(data []byte) error {
	if code := C.bridge_usb_write(&l.handle, unsafe.Pointer(unsafe.SliceData(data)), C.UInt32(len(data))); code != 0 {
		return usbError(code)
	}
	return nil
}

func (l *usbLink) close() { C.bridge_usb_close(&l.handle) }
