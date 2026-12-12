package main

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	winUSB                  = windows.NewLazySystemDLL("winusb.dll")
	winUSBInitialize        = winUSB.NewProc("WinUsb_Initialize")
	winUSBFree              = winUSB.NewProc("WinUsb_Free")
	winUSBInterfaceSettings = winUSB.NewProc("WinUsb_QueryInterfaceSettings")
	winUSBSetPipePolicy     = winUSB.NewProc("WinUsb_SetPipePolicy")
	winUSBControl           = winUSB.NewProc("WinUsb_ControlTransfer")
	winUSBWrite             = winUSB.NewProc("WinUsb_WritePipe")
)

const usbOutPipe = 2

type usbLink struct {
	file            windows.Handle
	interfaceHandle uintptr
	number          byte
	rate            uint16
}

func openUSB(id string) (usbSession, error) {
	devices, err := listUSB()
	if err != nil {
		return nil, err
	}
	for _, d := range devices {
		if d.ID == id {
			return openWinUSB(d.path, d.rate)
		}
	}
	return nil, fmt.Errorf("USB device %s: %w", id, errDeviceMissing)
}

func openWinUSB(path string, rate uint16) (*usbLink, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	file, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_OVERLAPPED, 0)
	if errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		return nil, fmt.Errorf("USB interface is in use. Disconnect it in the browser or another application: %w", err)
	}
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_DEVICE_NOT_CONNECTED) {
		return nil, fmt.Errorf("WinUSB interface: %w", errDeviceMissing)
	}
	if err != nil {
		return nil, fmt.Errorf("open MicBridge WinUSB interface: %w", err)
	}
	l := &usbLink{file: file, rate: rate}
	ok, _, err := winUSBInitialize.Call(uintptr(file), uintptr(unsafe.Pointer(&l.interfaceHandle)))
	if ok == 0 {
		windows.CloseHandle(file)
		return nil, fmt.Errorf("initialize MicBridge WinUSB: %w", err)
	}
	var descriptor [9]byte
	ok, _, err = winUSBInterfaceSettings.Call(l.interfaceHandle, 0, uintptr(unsafe.Pointer(&descriptor[0])))
	if ok == 0 {
		l.close()
		return nil, fmt.Errorf("read MicBridge WinUSB descriptor: %w", err)
	}
	if descriptor[5] != 0xff || descriptor[6] != 0x42 || descriptor[7] != 1 {
		l.close()
		return nil, errors.New("unexpected MicBridge WinUSB interface descriptor")
	}
	l.number = descriptor[2]
	timeout := uint32(2000)
	ok, _, err = winUSBSetPipePolicy.Call(l.interfaceHandle, usbOutPipe, 3, 4, uintptr(unsafe.Pointer(&timeout)))
	if ok == 0 {
		l.close()
		return nil, fmt.Errorf("set MicBridge USB write timeout: %w", err)
	}
	return l, nil
}

func (l *usbLink) control(kind, request byte, data []byte) (int, error) {
	return l.controlValue(kind, request, 0, data)
}

func (l *usbLink) controlValue(kind, request byte, value uint16, data []byte) (int, error) {
	// The 64-bit WinUSB ABI passes WINUSB_SETUP_PACKET in one register.
	setup := uintptr(uint64(kind) | uint64(request)<<8 | uint64(value)<<16 | uint64(l.number)<<32 | uint64(len(data))<<48)
	var actual uint32
	ok, _, err := winUSBControl.Call(l.interfaceHandle, setup, uintptr(unsafe.Pointer(unsafe.SliceData(data))),
		uintptr(len(data)), uintptr(unsafe.Pointer(&actual)), 0)
	if ok == 0 {
		return 0, err
	}
	return int(actual), nil
}

func (l *usbLink) preferredRate() uint16 { return l.rate }

func (l *usbLink) selectMode() error {
	_, err := l.control(0x41, 0x43, nil)
	return err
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
	if errors.Is(err, windows.ERROR_GEN_FAILURE) {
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
	var actual uint32
	ok, _, err := winUSBWrite.Call(l.interfaceHandle, usbOutPipe,
		uintptr(unsafe.Pointer(unsafe.SliceData(data))), uintptr(len(data)), uintptr(unsafe.Pointer(&actual)), 0)
	if ok == 0 {
		return err
	}
	if int(actual) != len(data) {
		return fmt.Errorf("short USB audio write: %d of %d bytes", actual, len(data))
	}
	return nil
}

func (l *usbLink) close() {
	winUSBFree.Call(l.interfaceHandle)
	windows.CloseHandle(l.file)
}
