package main

import (
	"context"
	"fmt"
	"time"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/saltosystems/winrt-go"
	winbt "github.com/saltosystems/winrt-go/windows/devices/bluetooth"
	gatt "github.com/saltosystems/winrt-go/windows/devices/bluetooth/genericattributeprofile"
	"github.com/saltosystems/winrt-go/windows/foundation"
	"github.com/saltosystems/winrt-go/windows/storage/streams"
)

func checkGatt(code gatt.GattCommunicationStatus, err error) error {
	if err != nil {
		return err
	}
	if code != gatt.GattCommunicationStatusSuccess {
		return fmt.Errorf("Windows GATT transaction returned status %d", code)
	}
	return nil
}

func (l *bleLink) status(buf []byte) (int, error) { return readBLE(l.state, buf) }

func (l *bleLink) audioAcks() <-chan audioStatus { return l.acks }

func subscribeBLEAcks(ctx context.Context, characteristic *gatt.GattCharacteristic) (bleAckQueue, func(), error) {
	acks := make(bleAckQueue, 1)
	iid := winrt.ParameterizedInstanceGUID(foundation.GUIDTypedEventHandler,
		gatt.SignatureGattCharacteristic, gatt.SignatureGattValueChangedEventArgs)
	handler := foundation.NewTypedEventHandler(ole.NewGUID(iid), func(_ *foundation.TypedEventHandler, _, arg unsafe.Pointer) {
		value, err := (*gatt.GattValueChangedEventArgs)(arg).GetCharacteristicValue()
		if err != nil {
			return
		}
		defer value.Release()
		var data [audioStatusSize]byte
		n, err := readBLEBuffer(value, data[:])
		if err == nil && n == len(data) {
			acks.publish(data[:])
		}
	})
	token, err := characteristic.AddValueChanged(handler)
	if err != nil {
		handler.Release()
		return nil, nil, err
	}
	unsubscribe := func() {
		_ = characteristic.RemoveValueChanged(token)
		handler.Release()
	}
	op, err := characteristic.WriteClientCharacteristicConfigurationDescriptorAsync(
		gatt.GattClientCharacteristicConfigurationDescriptorValueNotify)
	if err == nil {
		result, awaitErr := awaitWinRT(ctx, op, gatt.SignatureGattCommunicationStatus)
		err = checkGatt(gatt.GattCommunicationStatus(uintptr(result)), awaitErr)
	}
	if err != nil {
		unsubscribe()
		return nil, nil, err
	}
	return acks, unsubscribe, nil
}

func (l *bleLink) version(buf []byte) (int, error) {
	if l.firmware == nil {
		return 0, nil
	}
	return readBLE(l.firmware, buf)
}

func (l *bleLink) profile(buf []byte) (int, error) {
	if l.audioProfile == nil {
		return 0, nil
	}
	return readBLE(l.audioProfile, buf)
}

func (l *bleLink) channels(buf []byte) (int, error) {
	if l.audioChannels == nil {
		return 0, nil
	}
	return readBLE(l.audioChannels, buf)
}

func (l *bleLink) readName(buf []byte) (int, error) {
	if l.name == nil {
		return 0, nil
	}
	return readBLE(l.name, buf)
}

func (l *bleLink) writeName(data []byte) error {
	return writeBLE(l.name, gatt.GattWriteOptionWriteWithResponse, data)
}

func (l *bleLink) restart() error {
	if l.restartControl == nil {
		return errRestartUnsupported
	}
	return writeBLE(l.restartControl, gatt.GattWriteOptionWriteWithResponse, []byte{1})
}

func (l *bleLink) streamRequest() (byte, bool, error) {
	if l.streamButton == nil {
		return 0, false, nil
	}
	var value [1]byte
	n, err := readBLE(l.streamButton, value[:])
	return value[0], n == 1, err
}

func (l *bleLink) nextTrackRequest() (byte, bool, error) {
	if l.nextTrackButton == nil {
		return 0, false, nil
	}
	var value [1]byte
	n, err := readBLE(l.nextTrackButton, value[:])
	return value[0], n == 1, err
}

func (l *bleLink) storeStatus(buf []byte) (int, error) {
	if l.store == nil {
		return 0, nil
	}
	return readBLE(l.store, buf)
}

func (l *bleLink) storeCommand(data []byte) error {
	return writeBLE(l.store, gatt.GattWriteOptionWriteWithResponse, data)
}

func (l *bleLink) storeSegments(sector uint16, buf []byte) (int, error) {
	if l.segments == nil {
		return 0, nil
	}
	if err := writeBLE(l.segments, gatt.GattWriteOptionWriteWithResponse, []byte{byte(sector), byte(sector >> 8)}); err != nil {
		return 0, err
	}
	return readBLE(l.segments, buf)
}

func (l *bleLink) command(data []byte) error {
	return writeBLE(l.control, gatt.GattWriteOptionWriteWithResponse, data)
}

func (l *bleLink) write(data []byte) error {
	return writeBLE(l.audio, gatt.GattWriteOptionWriteWithoutResponse, data)
}

func readBLE(c *gatt.GattCharacteristic, target []byte) (int, error) {
	release, err := initWinRT()
	if err != nil {
		return 0, err
	}
	defer release()
	op, err := c.ReadValueWithCacheModeAsync(winbt.BluetoothCacheModeUncached)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	raw, err := awaitWinRT(ctx, op, gatt.SignatureGattReadResult)
	if err != nil {
		return 0, err
	}
	result := (*gatt.GattReadResult)(raw)
	defer result.Release()
	if err := checkGatt(result.GetStatus()); err != nil {
		return 0, err
	}
	value, err := result.GetValue()
	if err != nil {
		return 0, err
	}
	defer value.Release()
	return readBLEBuffer(value, target)
}

func readBLEBuffer(value *streams.IBuffer, target []byte) (int, error) {
	size, err := value.GetLength()
	if err != nil || uint32(len(target)) < size {
		return int(size), err
	}
	reader, err := streams.DataReaderFromBuffer(value)
	if err != nil {
		return 0, err
	}
	defer reader.Release()
	buf, err := reader.ReadBytes(size)
	return copy(target, buf), err
}

func writeBLE(c *gatt.GattCharacteristic, option gatt.GattWriteOption, data []byte) error {
	release, err := initWinRT()
	if err != nil {
		return err
	}
	defer release()
	writer, err := streams.NewDataWriter()
	if err != nil {
		return err
	}
	defer writer.Release()
	if err := writer.WriteBytes(uint32(len(data)), data); err != nil {
		return err
	}
	value, err := writer.DetachBuffer()
	if err != nil {
		return err
	}
	defer value.Release()
	op, err := c.WriteValueWithOptionAsync(value, option)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	status, err := awaitWinRT(ctx, op, gatt.SignatureGattCommunicationStatus)
	return checkGatt(gatt.GattCommunicationStatus(uintptr(status)), err)
}
