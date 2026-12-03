package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/saltosystems/winrt-go"
	winbt "github.com/saltosystems/winrt-go/windows/devices/bluetooth"
	"github.com/saltosystems/winrt-go/windows/devices/bluetooth/advertisement"
	"github.com/saltosystems/winrt-go/windows/foundation"
	"golang.org/x/sys/windows"
)

func parseBLEID(id string) (string, error) {
	mac, err := net.ParseMAC(id)
	if err != nil || len(mac) != 6 {
		return "", errors.New("use the Bluetooth address from micbridge devices bt")
	}
	return strings.ToUpper(mac.String()), nil
}

type bleAdvertisement struct {
	target
	service bool
}

func listBLE(ctx context.Context, id string) ([]target, error) {
	release, err := initWinRT()
	if err != nil {
		return nil, err
	}
	defer release()
	service, err := windows.GUIDFromString("{" + bleService + "}")
	if err != nil {
		return nil, err
	}
	w, err := advertisement.NewBluetoothLEAdvertisementWatcher()
	if err != nil {
		return nil, fmt.Errorf("open Windows Bluetooth scanner: %w", err)
	}
	defer w.Release()
	if err := w.SetScanningMode(advertisement.BluetoothLEScanningModeActive); err != nil {
		return nil, err
	}
	ads := make(chan bleAdvertisement, 64)
	watcherType := advertisement.SignatureBluetoothLEAdvertisementWatcher
	adGUID := winrt.ParameterizedInstanceGUID(foundation.GUIDTypedEventHandler, watcherType,
		advertisement.SignatureBluetoothLEAdvertisementReceivedEventArgs)
	handler := foundation.NewTypedEventHandler(ole.NewGUID(adGUID), func(_ *foundation.TypedEventHandler, _, arg unsafe.Pointer) {
		observed, ok := parseAdvertisement((*advertisement.BluetoothLEAdvertisementReceivedEventArgs)(arg), service)
		if ok {
			select {
			case ads <- observed:
			default:
			}
		}
	})
	defer handler.Release()
	token, err := w.AddReceived(handler)
	if err != nil {
		return nil, fmt.Errorf("watch Bluetooth advertisements: %w", err)
	}
	defer w.RemoveReceived(token)
	stopped := make(chan error, 1)
	stopGUID := winrt.ParameterizedInstanceGUID(foundation.GUIDTypedEventHandler, watcherType,
		advertisement.SignatureBluetoothLEAdvertisementWatcherStoppedEventArgs)
	stopHandler := foundation.NewTypedEventHandler(ole.NewGUID(stopGUID), func(_ *foundation.TypedEventHandler, _, arg unsafe.Pointer) {
		code, err := (*advertisement.BluetoothLEAdvertisementWatcherStoppedEventArgs)(arg).GetError()
		if err == nil && code != winbt.BluetoothErrorSuccess {
			err = fmt.Errorf("Windows Bluetooth scan stopped with code %d", code)
		}
		stopped <- err
	})
	defer stopHandler.Release()
	stopToken, err := w.AddStopped(stopHandler)
	if err != nil {
		return nil, err
	}
	defer w.RemoveStopped(stopToken)
	if err := w.Start(); err != nil {
		return nil, fmt.Errorf("start Windows Bluetooth scan: %w", err)
	}
	defer w.Stop()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	seen := make(map[string]bleAdvertisement)
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case err := <-stopped:
			if err == nil {
				err = errors.New("Windows Bluetooth scan stopped before discovery finished")
			}
			return nil, err
		case <-timeout.C:
			if id != "" {
				return nil, fmt.Errorf("Bluetooth device %s: %w", id, errDeviceMissing)
			}
			var found []target
			for _, candidate := range seen {
				if candidate.service {
					if candidate.Name == "" {
						candidate.Name = "MicBridge"
					}
					found = append(found, candidate.target)
				}
			}
			return found, nil
		case ad := <-ads:
			prev := seen[ad.ID]
			ad.service = ad.service || prev.service
			if ad.Name == "" {
				ad.Name = prev.Name
			}
			seen[ad.ID] = ad
			if ad.service && ad.ID == id {
				return []target{ad.target}, nil
			}
		}
	}
}

func parseAdvertisement(args *advertisement.BluetoothLEAdvertisementReceivedEventArgs, service windows.GUID) (bleAdvertisement, bool) {
	address, err := args.GetBluetoothAddress()
	if err != nil || address == 0 {
		return bleAdvertisement{}, false
	}
	adv, err := args.GetAdvertisement()
	if err != nil || adv == nil {
		return bleAdvertisement{}, false
	}
	defer adv.Release()
	name, _ := adv.GetLocalName()
	mac := net.HardwareAddr{byte(address >> 40), byte(address >> 32), byte(address >> 24), byte(address >> 16), byte(address >> 8), byte(address)}
	result := bleAdvertisement{target: target{Transport: bt, ID: strings.ToUpper(mac.String()), Name: name}}
	uuids, err := adv.GetServiceUuids()
	if err != nil || uuids == nil {
		return result, true
	}
	defer uuids.Release()
	size, err := uuids.GetSize()
	if err != nil {
		return result, true
	}
	for i := uint32(0); i < size; i++ {
		var guid windows.GUID
		hr, _, _ := syscall.SyscallN(uuids.VTable().GetAt, uintptr(unsafe.Pointer(uuids)), uintptr(i), uintptr(unsafe.Pointer(&guid)))
		if hr == 0 && guid == service {
			result.service = true
			break
		}
	}
	return result, true
}
