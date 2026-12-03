package main

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/tinygo-org/cbgo"
)

var bleUUID = regexp.MustCompile(`^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$`)

func parseBLEID(id string) (string, error) {
	if !bleUUID.MatchString(id) {
		return "", errors.New("use the Bluetooth UUID from micbridge devices bt")
	}
	return id, nil
}

func listBLE(ctx context.Context, id string) ([]target, error) {
	cm, delegate, err := startCentral(ctx)
	if err != nil {
		return nil, err
	}
	peers, err := scanBLE(ctx, cm, delegate.peers, id)
	if err != nil {
		return nil, err
	}
	found := make([]target, 0, len(peers))
	for _, peer := range peers {
		found = append(found, peer.target)
	}
	return found, nil
}

type blePeer struct {
	target
	peripheral cbgo.Peripheral
}

type centralDelegate struct {
	cbgo.CentralManagerDelegateBase
	peers     chan blePeer
	connected chan error
}

func (d *centralDelegate) DidDiscoverPeripheral(_ cbgo.CentralManager, p cbgo.Peripheral, adv cbgo.AdvFields, _ int) {
	name := adv.LocalName
	if name == "" {
		name = p.Name()
	}
	select {
	case d.peers <- blePeer{target: target{Transport: bt, ID: strings.ToUpper(p.Identifier().String()), Name: name}, peripheral: p}:
	default:
	}
}

func (d *centralDelegate) DidConnectPeripheral(cbgo.CentralManager, cbgo.Peripheral) {
	d.connected <- nil
}

func (d *centralDelegate) DidFailToConnectPeripheral(_ cbgo.CentralManager, _ cbgo.Peripheral, err error) {
	if err == nil {
		err = errors.New("CoreBluetooth connection failed")
	}
	d.connected <- err
}

func startCentral(ctx context.Context) (cbgo.CentralManager, *centralDelegate, error) {
	cm := cbgo.NewCentralManager(nil)
	d := &centralDelegate{peers: make(chan blePeer, 32), connected: make(chan error, 1)}
	cm.SetDelegate(d)
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for {
		switch cm.State() {
		case cbgo.ManagerStatePoweredOn:
			return cm, d, nil
		case cbgo.ManagerStateUnauthorized:
			return cm, d, errors.New("Bluetooth access denied. Allow your terminal in System Settings > Privacy & Security > Bluetooth")
		case cbgo.ManagerStatePoweredOff, cbgo.ManagerStateUnsupported:
			return cm, d, errors.New("Bluetooth is off or unsupported")
		}
		if err := wait(ctx, 100*time.Millisecond); err != nil {
			return cm, d, fmt.Errorf("start CoreBluetooth: %w", err)
		}
	}
}

func scanBLE(ctx context.Context, cm cbgo.CentralManager, peers <-chan blePeer, id string) ([]blePeer, error) {
	service, err := cbgo.ParseUUID(bleService)
	if err != nil {
		return nil, err
	}
	cm.Scan([]cbgo.UUID{service}, nil)
	defer cm.StopScan()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	var found []blePeer
	seen := make(map[string]bool)
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-timeout.C:
			if id != "" {
				return nil, fmt.Errorf("Bluetooth device %s: %w", id, errDeviceMissing)
			}
			return found, nil
		case peer := <-peers:
			if id != "" {
				if peer.ID == id {
					return []blePeer{peer}, nil
				}
			} else if !seen[peer.ID] {
				seen[peer.ID] = true
				found = append(found, peer)
			}
		}
	}
}
