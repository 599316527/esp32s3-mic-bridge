package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
)

const cliVersion = "0.2.0"

var usbID = regexp.MustCompile(`^[0-9A-F]{12}$`)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := rootCommand().ExecuteContext(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "micbridge:", err)
		os.Exit(1)
	}
}

func parseTransport(mode string) (transport, error) {
	switch mode {
	case "usb":
		return usb, nil
	case "bt":
		return bt, nil
	default:
		return "", errors.New("transport must be bt or usb")
	}
}

func parseTarget(mode transport, id string) (target, error) {
	id = strings.ToUpper(strings.TrimSpace(id))
	if mode == usb && !usbID.MatchString(id) {
		return target{}, errors.New("use the full USB serial number from micbridge devices usb")
	}
	if mode == bt {
		var err error
		id, err = parseBLEID(id)
		if err != nil {
			return target{}, err
		}
	}
	return target{Transport: mode, ID: id}, nil
}

func rootCommand() *cobra.Command {
	var selectedID string
	var preload uint32
	root := &cobra.Command{
		Use: "micbridge", Short: "Control a MicBridge ESP32-S3 over USB or Bluetooth LE",
		Version: cliVersion, SilenceUsage: true, SilenceErrors: true,
	}
	root.SetOut(os.Stdout)
	root.SetErr(os.Stderr)
	root.PersistentFlags().StringVarP(&selectedID, "serial", "s", "", "require this device ID for a connected command")
	root.AddCommand(&cobra.Command{Use: "version", Short: "Show the CLI version", Args: cobra.NoArgs,
		Run: func(cmd *cobra.Command, _ []string) { cmd.Println("micbridge", cliVersion) }})
	root.AddCommand(&cobra.Command{Use: "devices [bt|usb]", Short: "Discover MicBridge devices", Args: cobra.MaximumNArgs(1), RunE: showDevices})
	root.AddCommand(&cobra.Command{Use: "pair <bt|usb> <device-id>", Short: "Remember a discovered device for this transport", Args: cobra.ExactArgs(2), RunE: pairDevice})
	root.AddCommand(&cobra.Command{Use: "connect <bt|usb> [device-id]", Short: "Open a persistent device connection", Args: cobra.RangeArgs(1, 2), RunE: connectDevice})
	root.AddCommand(&cobra.Command{Use: "_serve <bt|usb> <device-id>", Hidden: true, Args: cobra.ExactArgs(2), RunE: serveDevice})
	for _, action := range []struct{ name, help string }{
		{"status", "Show the attached device, firmware and audio state"},
		{"pause", "Pause audio output"}, {"resume", "Resume audio output"}, {"stop", "Stop audio output"},
		{"disconnect", "Release the active device connection"},
	} {
		root.AddCommand(&cobra.Command{Use: action.name, Short: action.help, Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error {
				ctx, cancel := context.WithTimeout(cmd.Context(), 15*time.Second)
				defer cancel()
				reply, err := daemonRequest(ctx, request{Command: action.name, ID: selectedID})
				if err != nil {
					return err
				}
				if action.name == "disconnect" {
					if err := waitForDisconnect(ctx); err != nil {
						return err
					}
					cmd.Printf("Disconnected %s %s\n", reply.Target.Transport, reply.Target.ID)
				} else {
					printStatus(cmd, reply)
				}
				return nil
			}})
	}
	stream := &cobra.Command{Use: "stream <audio.wav>", Aliases: []string{"push"}, Short: "Stream a mono PCM16 WAV to the device microphone", Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			path, err := filepath.Abs(args[0])
			if err != nil {
				return err
			}
			result, err := daemonRequest(cmd.Context(), request{Command: "stream", ID: selectedID, Path: path, Preload: preload})
			if err != nil {
				return err
			}
			printStatus(cmd, result)
			return nil
		}}
	stream.Flags().Uint32Var(&preload, "preload", 3, "preload duration in seconds (3–30)")
	root.AddCommand(stream)
	return root
}

func printStatus(cmd *cobra.Command, r response) {
	version := r.Firmware
	if version == "" {
		version = "unknown"
	}
	s := r.Status
	cmd.Printf("%s %s\tfirmware %s\t%s\t%d Hz\t%d/%d bytes played\t%d underruns\tUSB capture %t\n",
		r.Target.Transport, r.Target.ID, version, s.State, s.SampleRate, s.Played, s.Total, s.Underruns, s.Capture)
}

func showDevices(cmd *cobra.Command, args []string) error {
	var mode transport
	if len(args) != 0 {
		var err error
		mode, err = parseTransport(args[0])
		if err != nil {
			return err
		}
	}
	cmd.Println("TRANSPORT\tDEVICE ID\tNAME")
	if mode == "" || mode == usb {
		devices, err := listUSB()
		if err != nil {
			return err
		}
		for _, d := range devices {
			cmd.Printf("usb\t%s\t%s\n", d.ID, d.Name)
		}
	}
	if mode == "" || mode == bt {
		peers, err := listBLE(cmd.Context(), "")
		if err != nil {
			return err
		}
		for _, d := range peers {
			cmd.Printf("bt\t%s\t%s\n", d.ID, d.Name)
		}
	}
	return nil
}

func pairDevice(cmd *cobra.Command, args []string) error {
	mode, err := parseTransport(args[0])
	if err != nil {
		return err
	}
	d, err := parseTarget(mode, args[1])
	if err != nil {
		return err
	}
	if mode == bt {
		if _, err := listBLE(cmd.Context(), d.ID); err != nil {
			return err
		}
	} else {
		devices, err := listUSB()
		if err != nil {
			return err
		}
		found := false
		for _, candidate := range devices {
			found = found || candidate.ID == d.ID
		}
		if !found {
			return fmt.Errorf("USB device %s: %w", d.ID, errDeviceMissing)
		}
	}
	if err := remember(d); err != nil {
		return err
	}
	cmd.Printf("Paired %s %s\n", mode, d.ID)
	return nil
}

func connectDevice(cmd *cobra.Command, args []string) error {
	mode, err := parseTransport(args[0])
	if err != nil {
		return err
	}
	var id string
	if len(args) == 2 {
		id = args[1]
	} else {
		id, err = remembered(mode)
		if err != nil {
			return err
		}
	}
	d, err := parseTarget(mode, id)
	if err != nil {
		return err
	}
	result, err := startDaemon(cmd.Context(), d)
	if err != nil {
		return err
	}
	printStatus(cmd, result)
	return nil
}

func serveDevice(cmd *cobra.Command, args []string) error {
	mode, err := parseTransport(args[0])
	if err == nil {
		var d target
		d, err = parseTarget(mode, args[1])
		if err == nil {
			err = runDaemon(cmd.Context(), d)
		}
	}
	if err != nil {
		return json.NewEncoder(os.Stdout).Encode(response{Error: err.Error()})
	}
	return nil
}
