package main

import (
	"context"
	"fmt"
	"time"

	winbt "github.com/saltosystems/winrt-go/windows/devices/bluetooth"
	gatt "github.com/saltosystems/winrt-go/windows/devices/bluetooth/genericattributeprofile"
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

func (l *bleLink) version(buf []byte) (int, error) {
	if l.firmware == nil {
		return 0, nil
	}
	return readBLE(l.firmware, buf)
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
