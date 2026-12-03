package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"time"
)

func waitForDisconnect(ctx context.Context) error {
	for {
		lock, err := lockDaemon()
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
	body, err := json.Marshal(q)
	if err != nil {
		return response{}, err
	}
	client := http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialDaemon(ctx)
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
