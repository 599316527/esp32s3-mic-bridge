package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func daemonKey(selected target) string {
	if selected.ID == "" {
		return "control"
	}
	sum := sha256.Sum256([]byte(string(selected.Transport) + "/" + selected.ID))
	return fmt.Sprintf("mb-%x", sum[:8])
}

func connectedTargets(id string) ([]target, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var targets []target
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".device") {
			continue
		}
		var selected target
		if err := loadJSON(filepath.Join(dir, entry.Name()), &selected); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return nil, err
		}
		if entry.Name() != daemonKey(selected)+".device" || (id != "" && !strings.EqualFold(selected.ID, id)) {
			continue
		}
		lock, err := lockDaemon(selected)
		if err == nil {
			if err := lock.Close(); err != nil {
				return nil, err
			}
		} else if errors.Is(err, errDaemonBusy) {
			targets = append(targets, selected)
		} else {
			return nil, err
		}
	}
	return targets, nil
}

func waitForDisconnect(ctx context.Context, selected target) error {
	for {
		lock, err := lockDaemon(selected)
		if err == nil {
			return lock.Close()
		}
		if !errors.Is(err, errDaemonBusy) {
			return err
		}
		if err := wait(ctx, 50*time.Millisecond); err != nil {
			return fmt.Errorf("wait for MicBridge to disconnect: %w", err)
		}
	}
}

func daemonRequest(ctx context.Context, q request) (response, error) {
	targets, err := connectedTargets(q.ID)
	if err != nil {
		return response{}, err
	}
	if len(targets) > 1 {
		return response{}, errors.New("choose a connected device with --serial")
	}
	if len(targets) == 1 {
		return daemonRequestTo(ctx, targets[0], q)
	}
	return daemonRequestTo(ctx, target{}, q)
}

func daemonRequestTo(ctx context.Context, selected target, q request) (response, error) {
	body, err := json.Marshal(q)
	if err != nil {
		return response{}, err
	}
	client := http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialDaemon(ctx, selected)
		},
	}}
	call, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://micbridge/control", bytes.NewReader(body))
	if err != nil {
		return response{}, err
	}
	result, err := client.Do(call)
	if err != nil {
		return response{}, err
	}
	defer result.Body.Close()
	return receiveResponse(json.NewDecoder(result.Body))
}

func receiveResponse(dec *json.Decoder) (response, error) {
	var r response
	if err := dec.Decode(&r); err != nil {
		return r, fmt.Errorf("read MicBridge response: %w", err)
	}
	if r.Error != "" {
		return r, errors.New(r.Error)
	}
	return r, nil
}

func startDaemon(ctx context.Context, selected target) (response, error) {
	executable, err := os.Executable()
	if err != nil {
		return response{}, err
	}
	child := exec.Command(executable, "_serve", string(selected.Transport), selected.ID)
	detachDaemon(child)
	pipe, err := child.StdoutPipe()
	if err != nil {
		return response{}, err
	}
	defer pipe.Close()
	if err := child.Start(); err != nil {
		return response{}, fmt.Errorf("start MicBridge process: %w", err)
	}
	type message struct {
		response
		err error
	}
	ready := make(chan message, 1)
	go func() {
		r, err := receiveResponse(json.NewDecoder(pipe))
		ready <- message{response: r, err: err}
	}()
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	select {
	case m := <-ready:
		if m.err != nil {
			return m.response, errors.Join(m.err, child.Wait())
		}
		return m.response, child.Process.Release()
	case <-ctx.Done():
		_ = child.Process.Kill()
		_ = child.Wait()
		return response{}, fmt.Errorf("connect to MicBridge: %w", ctx.Err())
	}
}
