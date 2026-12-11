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
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func lockDaemon(selected target) (*os.File, error) {
	dir, err := stateDir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, daemonKey(selected)+".lock")
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE,
		0, nil, windows.OPEN_ALWAYS, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		return nil, errDaemonBusy
	}
	if err != nil {
		return nil, fmt.Errorf("lock MicBridge connection: %w", err)
	}
	return os.NewFile(uintptr(handle), path), nil
}

func daemonSID() (string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", fmt.Errorf("identify Windows user: %w", err)
	}
	return user.User.Sid.String(), nil
}

func listenDaemon(selected target) (net.Listener, error) {
	sid, err := daemonSID()
	if err != nil {
		return nil, err
	}
	return winio.ListenPipe(daemonPipe(sid, selected), &winio.PipeConfig{
		SecurityDescriptor: "D:P(A;;GA;;;" + sid + ")",
	})
}

func dialDaemon(ctx context.Context, selected target) (net.Conn, error) {
	sid, err := daemonSID()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	conn, err := winio.DialPipeContext(ctx, daemonPipe(sid, selected))
	if errors.Is(err, os.ErrNotExist) {
		return nil, errNoConnection
	}
	return conn, err
}

func daemonPipe(sid string, selected target) string {
	if selected.ID == "" {
		return `\\.\pipe\micbridge-` + sid
	}
	return `\\.\pipe\micbridge-` + sid + "-" + daemonKey(selected)
}

func detachDaemon(child *exec.Cmd) {
	child.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP,
	}
}

func openAudio(path string) (*os.File, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("audio input must be a regular WAV file")
	}
	return os.Open(path)
}
