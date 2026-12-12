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
	central                           cbgo.CentralManager
	peer                              cbgo.Peripheral
	reply                             chan gattResult
	ready                             chan struct{}
	closeOnce                         sync.Once
	control, audio                    cbgo.Characteristic
	state, firmware                   cbgo.Characteristic
	name, audioProfile, audioChannels cbgo.Characteristic
	store, segments                   cbgo.Characteristic
	restartControl, streamButton      cbgo.Characteristic
	nextTrackButton                   cbgo.Characteristic
	ack                               cbgo.Characteristic
	acks                              bleAckQueue
	ackSubscribed                     bool
	hasFirmwareVersion                bool
	hasName, hasProfile, hasChannels  bool
	hasStore, hasSegments             bool
	hasRestart, hasStreamButton       bool
	hasNextTrack                      bool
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
	l := &bleLink{central: cm, peer: p, reply: make(chan gattResult, 1), ready: make(chan struct{}, 1),
		acks: make(bleAckQueue, 1)}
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
		var haveControl, haveAudio, haveState, haveAck bool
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
			case "83b90006-0c40-4b33-ae46-8a7b612bed12":
				l.name, l.hasName = characteristic, true
			case "83b90009-0c40-4b33-ae46-8a7b612bed12":
				l.audioProfile, l.hasProfile = characteristic, true
			case "83b9000b-0c40-4b33-ae46-8a7b612bed12":
				l.audioChannels, l.hasChannels = characteristic, true
			case bleStoreUUID:
				l.store, l.hasStore = characteristic, true
			case bleStoreSegmentsUUID:
				l.segments, l.hasSegments = characteristic, true
			case bleRestartUUID:
				l.restartControl, l.hasRestart = characteristic, true
			case bleStreamRequestUUID:
				l.streamButton, l.hasStreamButton = characteristic, true
			case bleNextTrackUUID:
				l.nextTrackButton, l.hasNextTrack = characteristic, true
			case bleAckUUID:
				l.ack, haveAck = characteristic, true
			}
		}
		if haveControl && haveAudio && haveState {
			if haveAck {
				l.peer.SetNotify(true, l.ack)
				_, err := l.await()
				if err != nil && l.peer.State() != cbgo.PeripheralStateConnected {
					return fmt.Errorf("subscribe to Bluetooth receive progress: %w", err)
				}
				l.ackSubscribed = err == nil && l.ack.IsNotifying()
			}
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

func (l *bleLink) audioAcks() <-chan audioStatus {
	if l.ackSubscribed {
		return l.acks
	}
	return nil
}

func (l *bleLink) version(buf []byte) (int, error) {
	if !l.hasFirmwareVersion {
		return 0, nil
	}
	return l.read(buf, l.firmware)
}

func (l *bleLink) command(data []byte) error {
	return l.writeWithResponse(data, l.control)
}

func (l *bleLink) profile(buf []byte) (int, error) {
	if !l.hasProfile {
		return 0, nil
	}
	return l.read(buf, l.audioProfile)
}

func (l *bleLink) channels(buf []byte) (int, error) {
	if !l.hasChannels {
		return 0, nil
	}
	return l.read(buf, l.audioChannels)
}

func (l *bleLink) readName(buf []byte) (int, error) {
	if !l.hasName {
		return 0, nil
	}
	return l.read(buf, l.name)
}

func (l *bleLink) writeName(data []byte) error { return l.writeWithResponse(data, l.name) }

func (l *bleLink) restart() error {
	if !l.hasRestart {
		return errRestartUnsupported
	}
	return l.writeWithResponse([]byte{1}, l.restartControl)
}

func (l *bleLink) streamRequest() (byte, bool, error) {
	if !l.hasStreamButton {
		return 0, false, nil
	}
	var value [1]byte
	n, err := l.read(value[:], l.streamButton)
	return value[0], n == 1, err
}

func (l *bleLink) nextTrackRequest() (byte, bool, error) {
	if !l.hasNextTrack {
		return 0, false, nil
	}
	var value [1]byte
	n, err := l.read(value[:], l.nextTrackButton)
	return value[0], n == 1, err
}

func (l *bleLink) storeStatus(buf []byte) (int, error) {
	if !l.hasStore {
		return 0, nil
	}
	return l.read(buf, l.store)
}

func (l *bleLink) storeCommand(data []byte) error {
	return l.writeWithResponse(data, l.store)
}

func (l *bleLink) storeSegments(sector uint16, buf []byte) (int, error) {
	if !l.hasSegments {
		return 0, nil
	}
	if err := l.writeWithResponse([]byte{byte(sector), byte(sector >> 8)}, l.segments); err != nil {
		return 0, err
	}
	return l.read(buf, l.segments)
}

func (l *bleLink) writeWithResponse(data []byte, c cbgo.Characteristic) error {
	if l.peer.State() != cbgo.PeripheralStateConnected {
		return errors.New("Bluetooth device disconnected")
	}
	l.peer.WriteCharacteristic(data, c, true)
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
	if c == l.ack {
		if err == nil {
			l.acks.publish(c.Value())
		}
		return
	}
	l.reply <- gattResult{data: c.Value(), err: err}
}

func (l *bleLink) DidUpdateNotificationState(_ cbgo.Peripheral, _ cbgo.Characteristic, err error) {
	l.reply <- gattResult{err: err}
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
