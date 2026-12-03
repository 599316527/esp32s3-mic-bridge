package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/tinygo-org/cbgo"
)

type gattResult struct {
	data []byte
	err  error
}

type bleLink struct {
	cbgo.PeripheralDelegateBase
	central            cbgo.CentralManager
	peer               cbgo.Peripheral
	reply              chan gattResult
	ready              chan struct{}
	closeOnce          sync.Once
	control, audio     cbgo.Characteristic
	state, firmware    cbgo.Characteristic
	hasFirmwareVersion bool
}

func connectBLE(ctx context.Context, id string) (*bleLink, error) {
	cm, delegate, err := startCentral(ctx)
	if err != nil {
		return nil, err
	}
	peers, err := scanBLE(ctx, cm, delegate.peers, id)
	if err != nil {
		return nil, err
	}
	p := peers[0].peripheral
	l := &bleLink{central: cm, peer: p, reply: make(chan gattResult, 1), ready: make(chan struct{}, 1)}
	cm.Connect(p, &cbgo.CentralManagerConnectOpts{})
	if err := awaitConnection(ctx, delegate.connected); err != nil {
		l.close()
		return nil, fmt.Errorf("connect Bluetooth device: %w", err)
	}
	if err := l.discover(); err != nil {
		l.close()
		return nil, err
	}
	return l, nil
}

func awaitConnection(ctx context.Context, result <-chan error) error {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	select {
	case err := <-result:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (l *bleLink) discover() error {
	l.peer.SetDelegate(l)
	service, err := cbgo.ParseUUID(bleService)
	if err != nil {
		return err
	}
	l.peer.DiscoverServices([]cbgo.UUID{service})
	if _, err := l.await(); err != nil {
		return fmt.Errorf("discover MicBridge BLE service: %w", err)
	}
	for _, found := range l.peer.Services() {
		if !strings.EqualFold(found.UUID().String(), bleService) {
			continue
		}
		l.peer.DiscoverCharacteristics(nil, found)
		if _, err := l.await(); err != nil {
			return fmt.Errorf("discover MicBridge BLE characteristics: %w", err)
		}
		var haveControl, haveAudio, haveState bool
		for _, characteristic := range found.Characteristics() {
			switch strings.ToLower(characteristic.UUID().String()) {
			case "83b90002-0c40-4b33-ae46-8a7b612bed12":
				l.control, haveControl = characteristic, true
			case "83b90003-0c40-4b33-ae46-8a7b612bed12":
				l.audio, haveAudio = characteristic, true
			case "83b90004-0c40-4b33-ae46-8a7b612bed12":
				l.state, haveState = characteristic, true
			case "83b90005-0c40-4b33-ae46-8a7b612bed12":
				l.firmware, l.hasFirmwareVersion = characteristic, true
			}
		}
		if haveControl && haveAudio && haveState {
			return nil
		}
	}
	return errors.New("MicBridge Bluetooth audio service is missing or incompatible")
}

func (l *bleLink) await() ([]byte, error) {
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case reply := <-l.reply:
		return reply.data, reply.err
	case <-timer.C:
		l.close()
		return nil, errors.New("Bluetooth operation timed out. Run micbridge disconnect and reconnect")
	}
}

func (l *bleLink) close() { l.closeOnce.Do(func() { l.central.CancelConnect(l.peer) }) }

func (l *bleLink) read(buf []byte, c cbgo.Characteristic) (int, error) {
	if l.peer.State() != cbgo.PeripheralStateConnected {
		return 0, errors.New("Bluetooth device disconnected")
	}
	l.peer.ReadCharacteristic(c)
	data, err := l.await()
	copy(buf, data)
	return len(data), err
}

func (l *bleLink) status(buf []byte) (int, error) { return l.read(buf, l.state) }

func (l *bleLink) version(buf []byte) (int, error) {
	if !l.hasFirmwareVersion {
		return 0, nil
	}
	return l.read(buf, l.firmware)
}

func (l *bleLink) command(data []byte) error {
	if l.peer.State() != cbgo.PeripheralStateConnected {
		return errors.New("Bluetooth device disconnected")
	}
	l.peer.WriteCharacteristic(data, l.control, true)
	_, err := l.await()
	return err
}

func (l *bleLink) write(data []byte) error {
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	for l.peer.State() == cbgo.PeripheralStateConnected {
		if l.peer.CanSendWriteWithoutResponse() {
			if len(data) > l.peer.MaximumWriteValueLength(false) {
				return errors.New("CoreBluetooth write limit is smaller than the negotiated packet")
			}
			l.peer.WriteCharacteristic(data, l.audio, false)
			return nil
		}
		select {
		case <-timer.C:
			return errors.New("Bluetooth write queue did not become available")
		case <-l.ready:
		}
	}
	return errors.New("Bluetooth device disconnected")
}

func (l *bleLink) DidDiscoverServices(_ cbgo.Peripheral, err error) {
	l.reply <- gattResult{err: err}
}

func (l *bleLink) DidDiscoverCharacteristics(_ cbgo.Peripheral, _ cbgo.Service, err error) {
	l.reply <- gattResult{err: err}
}

func (l *bleLink) DidUpdateValueForCharacteristic(_ cbgo.Peripheral, c cbgo.Characteristic, err error) {
	l.reply <- gattResult{data: c.Value(), err: err}
}

func (l *bleLink) DidWriteValueForCharacteristic(_ cbgo.Peripheral, _ cbgo.Characteristic, err error) {
	l.reply <- gattResult{err: err}
}

func (l *bleLink) IsReadyToSendWriteWithoutResponse(cbgo.Peripheral) {
	select {
	case l.ready <- struct{}{}:
	default:
	}
}
