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
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
)

const cliVersion = "0.2.4"

var usbID = regexp.MustCompile(`^[0-9A-F]{12}$`)
var deviceSuffix = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,16}$`)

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
	root.AddCommand(&cobra.Command{Use: "rename <suffix>", Short: "Save the connected device's name suffix",
		Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
			ctx, cancel := context.WithTimeout(cmd.Context(), 20*time.Second)
			defer cancel()
			if _, err := daemonRequest(ctx, request{Command: "rename", ID: selectedID, Suffix: args[0]}); err != nil {
				return err
			}
			cmd.Printf("Saved MicBridge-%s. Restart the device to update its system names.\n", args[0])
			return nil
		}})
	root.AddCommand(&cobra.Command{Use: "sample-rate <16000|24000|32000|48000>", Short: "Set the microphone sample rate for the active transport",
		Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
			rate, err := strconv.ParseUint(args[0], 10, 32)
			if err != nil || !validSampleRate(uint32(rate)) {
				return errors.New("sample rate must be 16000, 24000, 32000, or 48000 Hz")
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 20*time.Second)
			defer cancel()
			reply, err := daemonRequest(ctx, request{Command: "sample-rate", ID: selectedID, Rate: uint32(rate)})
			if err != nil {
				return err
			}
			printStatus(cmd, reply)
			return nil
		}})
	root.AddCommand(&cobra.Command{Use: "channels <1|2>", Short: "Set the microphone channel count for the active transport",
		Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
			channels, err := strconv.ParseUint(args[0], 10, 8)
			if err != nil || (channels != 1 && channels != 2) {
				return errors.New("channel count must be 1 or 2")
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 20*time.Second)
			defer cancel()
			reply, err := daemonRequest(ctx, request{Command: "channels", ID: selectedID, Channels: uint8(channels)})
			if err != nil {
				return err
			}
			printStatus(cmd, reply)
			return nil
		}})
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
	stream := &cobra.Command{Use: "stream <audio.wav>", Aliases: []string{"push"}, Short: "Stream a PCM16 WAV to the device microphone", Args: cobra.ExactArgs(1),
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
	var downloadRate uint32
	var downloadChannels uint8
	var appendDownload, overwriteDownload bool
	download := &cobra.Command{Use: "download <audio.wav> [audio.wav ...]", Short: "Write PCM16 WAV files to the device for offline playback",
		Args: cobra.MinimumNArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
			if appendDownload && overwriteDownload {
				return errors.New("choose either --append or --overwrite")
			}
			if !validSampleRate(downloadRate) || (downloadChannels != 1 && downloadChannels != 2) {
				return errors.New("set --sample-rate to 16000, 24000, 32000, or 48000 and --channels to 1 or 2")
			}
			files := make([]string, 0, len(args))
			for _, name := range args {
				path, err := filepath.Abs(name)
				if err != nil {
					return err
				}
				files = append(files, path)
			}
			reply, err := daemonRequest(cmd.Context(), request{Command: "download", ID: selectedID,
				Files: files, Rate: downloadRate, Channels: downloadChannels, Overwrite: overwriteDownload})
			if report := reply.Download; report != nil && report.Count != 0 {
				cmd.Printf("Saved %d file(s), %d PCM bytes. Device storage: %d/%d bytes used.\n",
					report.Count, report.Bytes, report.Used, report.Capacity)
				if report.Truncated != "" {
					cmd.Printf("Saved the portion that fit: %s\n", report.Truncated)
				}
			}
			return err
		}}
	download.Flags().Uint32Var(&downloadRate, "sample-rate", 0, "WAV sample rate in Hz")
	download.Flags().Uint8Var(&downloadChannels, "channels", 0, "WAV channel count (1 or 2)")
	download.Flags().BoolVar(&appendDownload, "append", false, "Append to stored audio (default)")
	download.Flags().BoolVar(&overwriteDownload, "overwrite", false, "Replace all stored audio")
	root.AddCommand(download)
	return root
}

func printStatus(cmd *cobra.Command, r response) {
	version := r.Firmware
	if version == "" {
		version = "unknown"
	}
	s := r.Status
	cmd.Printf("%s %s\tfirmware %s\t%s\t%d Hz, %d ch\t%d/%d bytes played\t%d underruns\tUSB capture %t\n",
		r.Target.Transport, r.Target.ID, version, s.State, s.SampleRate, s.Channels, s.Played, s.Total, s.Underruns, s.Capture)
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
