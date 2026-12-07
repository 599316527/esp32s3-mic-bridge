package main

import (
	"errors"
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	micBridgeInterface = windows.GUID{
		Data1: 0x18a31ad8, Data2: 0x7746, Data3: 0x4d6f,
		Data4: [8]byte{0x97, 0x33, 0x80, 0xa5, 0x05, 0xbc, 0x1d, 0x81},
	}
	setupAPI              = windows.NewLazySystemDLL("setupapi.dll")
	enumDeviceInterfaces  = setupAPI.NewProc("SetupDiEnumDeviceInterfaces")
	deviceInterfaceDetail = setupAPI.NewProc("SetupDiGetDeviceInterfaceDetailW")
	configurationManager  = windows.NewLazySystemDLL("cfgmgr32.dll")
	getParent             = configurationManager.NewProc("CM_Get_Parent")
	getDeviceID           = configurationManager.NewProc("CM_Get_Device_IDW")
)

type usbDevice struct {
	target
	path string
	rate uint16
}

type deviceInterfaceData struct {
	size     uint32
	class    windows.GUID
	flags    uint32
	reserved uintptr
}

type deviceInfoData struct {
	size     uint32
	class    windows.GUID
	instance windows.DEVINST
	reserved uintptr
}

func listUSB() ([]usbDevice, error) {
	set, err := windows.SetupDiGetClassDevsEx(&micBridgeInterface, "", 0,
		windows.DIGCF_PRESENT|windows.DIGCF_DEVICEINTERFACE, 0, "")
	if err != nil {
		return nil, fmt.Errorf("list WinUSB interfaces: %w", err)
	}
	defer set.Close()
	var devices []usbDevice
	for index := 0; ; index++ {
		var iface deviceInterfaceData
		iface.size = uint32(unsafe.Sizeof(iface))
		ok, _, err := enumDeviceInterfaces.Call(uintptr(set), 0, uintptr(unsafe.Pointer(&micBridgeInterface)),
			uintptr(index), uintptr(unsafe.Pointer(&iface)))
		if ok == 0 {
			if errors.Is(err, windows.ERROR_NO_MORE_ITEMS) {
				return devices, nil
			}
			return nil, fmt.Errorf("enumerate WinUSB interface: %w", err)
		}
		path, instance, err := readUSBInterface(set, &iface)
		if err != nil {
			return nil, err
		}
		id, rate, err := usbSerial(instance)
		if err != nil {
			return nil, err
		}
		devices = append(devices, usbDevice{
			target: target{Transport: usb, ID: id, Name: "BridgeMic-" + id[len(id)-4:]}, path: path, rate: rate,
		})
	}
}

func readUSBInterface(set windows.DevInfo, iface *deviceInterfaceData) (string, windows.DEVINST, error) {
	var size uint32
	_, _, err := deviceInterfaceDetail.Call(uintptr(set), uintptr(unsafe.Pointer(iface)), 0, 0,
		uintptr(unsafe.Pointer(&size)), 0)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || size < 8 {
		return "", 0, fmt.Errorf("size WinUSB interface detail: %w", err)
	}
	buf := make([]uint16, (size+1)/2)
	// On 64-bit Windows cbSize is 8, but the UTF-16 path starts after the DWORD.
	*(*uint32)(unsafe.Pointer(&buf[0])) = 8
	var info deviceInfoData
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, err := deviceInterfaceDetail.Call(uintptr(set), uintptr(unsafe.Pointer(iface)),
		uintptr(unsafe.Pointer(&buf[0])), uintptr(size), 0, uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return "", 0, fmt.Errorf("read WinUSB interface detail: %w", err)
	}
	return windows.UTF16ToString(buf[2:]), info.instance, nil
}

func usbSerial(instance windows.DEVINST) (string, uint16, error) {
	var parent windows.DEVINST
	code, _, _ := getParent.Call(uintptr(unsafe.Pointer(&parent)), uintptr(instance), 0)
	if code != 0 {
		return "", 0, fmt.Errorf("find the MicBridge USB composite device: %w", windows.CONFIGRET(code))
	}
	var buf [windows.MAX_DEVICE_ID_LEN]uint16
	code, _, _ = getDeviceID.Call(uintptr(parent), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0)
	if code != 0 {
		return "", 0, fmt.Errorf("read MicBridge USB device ID: %w", windows.CONFIGRET(code))
	}
	instanceID := strings.ToUpper(windows.UTF16ToString(buf[:]))
	id, ok := strings.CutPrefix(instanceID, `USB\VID_303A&PID_4001\`)
	rate := uint16(48000)
	if !ok {
		id, ok = strings.CutPrefix(instanceID, `USB\VID_CAFE&PID_4030\`)
		rate = 16000
	}
	if !ok || !usbID.MatchString(id) {
		return "", 0, fmt.Errorf("unexpected MicBridge USB device ID %q", instanceID)
	}
	return id, rate, nil
}
