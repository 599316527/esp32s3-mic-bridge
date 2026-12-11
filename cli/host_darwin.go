package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func lockDaemon(selected target) (*os.File, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(dir, daemonKey(selected)+".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errDaemonBusy
		}
		return nil, fmt.Errorf("lock MicBridge connection: %w", err)
	}
	return lock, nil
}

func listenDaemon(selected target) (net.Listener, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, daemonKey(selected)+".sock")
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return net.Listen("unix", path)
}

func dialDaemon(ctx context.Context, selected target) (net.Conn, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", filepath.Join(dir, daemonKey(selected)+".sock"))
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED) {
		return nil, errNoConnection
	}
	return conn, err
}

func detachDaemon(child *exec.Cmd) { child.SysProcAttr = &syscall.SysProcAttr{Setsid: true} }

func openAudio(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
