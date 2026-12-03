package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

func pairingPath(mode transport) (string, error) {
	config, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(config, "micbridge", string(mode)+".target"), nil
}

func remembered(mode transport) (string, error) {
	path, err := pairingPath(mode)
	if err != nil {
		return "", err
	}
	id, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("no remembered %s device. Run micbridge pair %s <device-id> or pass a device ID to connect", mode, mode)
	}
	return string(id), err
}

func remember(d target) error {
	path, err := pairingPath(d.Transport)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, "pair-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.WriteString(d.ID + "\n")
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
