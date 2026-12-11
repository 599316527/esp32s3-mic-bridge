package main

import (
	"context"
	_ "embed"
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

//go:embed version.txt
var versionFile string

var cliVersion = strings.TrimSpace(versionFile)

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
		Use: "micbridge", Short: "Control MicBridge over USB or Bluetooth LE",
		Version: cliVersion, SilenceUsage: true, SilenceErrors: true,
	}
	root.SetOut(os.Stdout)
	root.SetErr(os.Stderr)
	root.PersistentFlags().StringVarP(&selectedID, "serial", "s", "", "target a specific connected device ID")
	root.AddCommand(&cobra.Command{Use: "version", Short: "Show the CLI version", Args: cobra.NoArgs,
		Run: func(cmd *cobra.Command, _ []string) { cmd.Println("micbridge", cliVersion) }})
	root.AddCommand(&cobra.Command{Use: "devices [bt|usb]", Short: "Discover MicBridge devices", Args: cobra.MaximumNArgs(1), RunE: showDevices})
	root.AddCommand(&cobra.Command{Use: "pair <bt|usb> <device-id>", Short: "Remember a discovered device for this transport", Args: cobra.ExactArgs(2), RunE: pairDevice})
	root.AddCommand(&cobra.Command{Use: "connect <bt|usb> [device-id]", Short: "Open a persistent device connection", Args: cobra.RangeArgs(1, 2), RunE: connectDevice})
	root.AddCommand(&cobra.Command{Use: "_serve <bt|usb> <device-id>", Hidden: true, Args: cobra.ExactArgs(2), RunE: serveDevice})
	var restartAfterRename bool
	rename := &cobra.Command{Use: "rename <suffix>", Short: "Save the connected device's name suffix",
		Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
			ctx, cancel := context.WithTimeout(cmd.Context(), 20*time.Second)
			defer cancel()
			if _, err := daemonRequest(ctx, request{Command: "rename", ID: selectedID, Suffix: args[0], Restart: restartAfterRename}); err != nil {
				return err
			}
			if restartAfterRename {
				cmd.Printf("Saved MicBridge-%s and restarted the device.\n", args[0])
			} else {
				cmd.Printf("Saved MicBridge-%s. Restart the device to update its system names.\n", args[0])
			}
			return nil
		}}
	rename.Flags().BoolVar(&restartAfterRename, "restart", false, "Restart the device after saving")
	root.AddCommand(rename, configureCommand(&selectedID))
	root.AddCommand(&cobra.Command{Use: "restart", Short: "Restart the selected device", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := context.WithTimeout(cmd.Context(), 15*time.Second)
			defer cancel()
			reply, err := daemonRequest(ctx, request{Command: "restart", ID: selectedID})
			if err == nil {
				cmd.Printf("Restarting %s %s\n", reply.Target.Transport, reply.Target.ID)
			}
			return err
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
		{"disconnect", "Release device connections"}, {"reconnect", "Reconnect to previously connected devices"},
	} {
		root.AddCommand(&cobra.Command{Use: action.name, Short: action.help, Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error { return controlDevices(cmd, selectedID, action.name) }})
	}
	var loopStream, compressStream bool
	stream := &cobra.Command{Use: "stream <audio-file> [audio-file ...]", Aliases: []string{"push"}, Short: "Stream audio to the connected microphones", Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			paths := make([]string, 0, len(args))
			for _, arg := range args {
				path, err := filepath.Abs(arg)
				if err != nil {
					return err
				}
				paths = append(paths, path)
			}
			compressed := compressStream
			if !cmd.Flags().Changed("compress") {
				prefs, err := loadPreferences()
				if err != nil {
					return err
				}
				compressed = prefs.Compress
			}
			return runQueue(cmd, selectedID, paths, preload, loopStream, false, compressed)
		}}
	stream.Flags().Uint32Var(&preload, "preload", 1, "seconds to load before streaming (1–30)")
	stream.Flags().BoolVar(&loopStream, "loop", false, "Repeat the queue until stopped")
	stream.Flags().BoolVar(&compressStream, "compress", false, "Stream as Opus (requires FFmpeg with libopus)")
	root.AddCommand(stream, playlistCommand(&selectedID), settingsCommand(), flashCommand())
	root.AddCommand(&cobra.Command{Use: "watch", Short: "Watch connection, loading, and microphone progress", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			for {
				if err := controlDevices(cmd, selectedID, "status"); err != nil {
					cmd.PrintErrln(err)
				}
				if err := wait(cmd.Context(), time.Second); err != nil {
					return nil
				}
			}
		}})
	var downloadRate uint32
	var downloadChannels uint8
	var appendDownload, overwriteDownload, storeNames, compress, plan bool
	var manifest string
	var deleteIndexes []int
	download := &cobra.Command{Use: "download <audio-file> [audio-file ...]", Short: "Write PCM16 or Opus audio to the device for offline playback",
		RunE: func(cmd *cobra.Command, args []string) error {
			if appendDownload && overwriteDownload {
				return errors.New("choose either --append or --overwrite")
			}
			if (downloadRate != 0 && !validSampleRate(downloadRate)) || downloadChannels > 2 {
				return errors.New("set --sample-rate to 16000, 24000, 32000, or 48000 and --channels to 1 or 2")
			}
			if len(args) == 0 && manifest == "" && len(deleteIndexes) == 0 {
				return errors.New("specify audio files, --manifest, or --delete")
			}
			if manifest != "" && (len(args) > 0 || downloadRate != 0 || downloadChannels != 0 || storeNames || compress) {
				return errors.New("specify audio files and format flags in the manifest or on the command line")
			}
			var tracks []downloadTrack
			if manifest != "" {
				if err := loadJSON(manifest, &tracks); err != nil {
					return err
				}
				for i := range tracks {
					if tracks[i].Path != "" && !filepath.IsAbs(tracks[i].Path) {
						tracks[i].Path = filepath.Join(filepath.Dir(manifest), tracks[i].Path)
					}
					path, err := filepath.Abs(tracks[i].Path)
					if err != nil || tracks[i].Path == "" {
						return fmt.Errorf("invalid path in manifest entry %d", i+1)
					}
					tracks[i].Path = path
				}
			}
			files := make([]string, 0, len(args))
			for _, name := range args {
				path, err := filepath.Abs(name)
				if err != nil {
					return err
				}
				files = append(files, path)
			}
			reply, err := daemonRequest(cmd.Context(), request{Command: "download-configured", ID: selectedID,
				Files: files, Rate: downloadRate, Channels: downloadChannels, Overwrite: overwriteDownload,
				StoreNames: storeNames, Compress: compress, Tracks: tracks, Indexes: deleteIndexes, Plan: plan})
			if report := reply.Download; report != nil && (report.Count != 0 || report.Deleted != 0 || (plan && err == nil)) {
				switch {
				case plan && overwriteDownload:
					cmd.Printf("Would replace stored audio with %d file(s). Storage: %d used now, %d/%d bytes after transfer.\n",
						report.Count, report.Initial, report.Used, report.Capacity)
				case plan:
					cmd.Printf("Would add %d file(s), delete %d file(s). Storage: %d used now, %d/%d bytes after transfer.\n",
						report.Count, report.Deleted, report.Initial, report.Used, report.Capacity)
				case overwriteDownload:
					cmd.Printf("Replaced stored audio with %d file(s), %d audio bytes. Device storage: %d/%d bytes used.\n",
						report.Count, report.Bytes, report.Used, report.Capacity)
				default:
					cmd.Printf("Saved %d file(s), %d audio bytes; deleted %d file(s). Device storage: %d/%d bytes used.\n",
						report.Count, report.Bytes, report.Deleted, report.Used, report.Capacity)
				}
				if report.Truncated != "" {
					cmd.Printf("Partial file: %s\n", report.Truncated)
				}
			}
			return err
		}}
	download.Flags().Uint32Var(&downloadRate, "sample-rate", 0, "Offline microphone rate in Hz (defaults to the device rate)")
	download.Flags().Uint8Var(&downloadChannels, "channels", 0, "Offline microphone channels (defaults to the device channel count)")
	download.Flags().BoolVar(&appendDownload, "append", false, "Append to stored audio (default)")
	download.Flags().BoolVar(&overwriteDownload, "overwrite", false, "Replace all stored audio")
	download.Flags().BoolVar(&storeNames, "store-filenames", false, "Save file names on the device")
	download.Flags().BoolVar(&compress, "compress", false, "Encode as Opus (requires FFmpeg with libopus)")
	download.Flags().StringVar(&manifest, "manifest", "", "JSON array of files with individual offline formats")
	download.Flags().IntSliceVar(&deleteIndexes, "delete", nil, "Delete these device file numbers before adding files (comma-separated)")
	download.Flags().BoolVar(&plan, "plan", false, "Preview used space and files without modifying the device")
	root.AddCommand(download)
	offline := &cobra.Command{Use: "offline", Short: "Manage offline audio stored on the device"}
	offline.AddCommand(&cobra.Command{Use: "list", Aliases: []string{"ls"}, Short: "List stored audio in playback order",
		Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := context.WithTimeout(cmd.Context(), 30*time.Second)
			defer cancel()
			reply, err := daemonRequest(ctx, request{Command: "offline-list", ID: selectedID})
			if err != nil {
				return err
			}
			if reply.Offline == nil {
				return errors.New("reconnect with this CLI version to manage offline files")
			}
			cmd.Println("NO.\tDURATION\tSAMPLE RATE\tCHANNELS\tCODEC\tNAME")
			for i, file := range reply.Offline.Files {
				seconds := file.DurationMS / 1000
				codec, name := "PCM16", file.Name
				if file.Compressed {
					codec = "Opus"
				}
				if name == "" {
					name = "-"
				}
				cmd.Printf("%d\t%02d:%02d\t%d Hz\t%d\t%s\t%q\n", i+1, seconds/60, seconds%60, file.Rate, file.Channels, codec, name)
			}
			cmd.Printf("Device storage: %d/%d bytes used.\n", reply.Offline.Used, reply.Offline.Capacity)
			return nil
		}})
	offline.AddCommand(&cobra.Command{Use: "delete <file-number> [file-number ...]", Aliases: []string{"rm"},
		Short: "Delete files by their numbers from offline list", Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			indexes := make([]int, 0, len(args))
			for _, arg := range args {
				index, err := strconv.Atoi(arg)
				if err != nil || index < 1 {
					return fmt.Errorf("invalid offline file number %q", arg)
				}
				indexes = append(indexes, index)
			}
			reply, err := daemonRequest(cmd.Context(), request{Command: "offline-delete", ID: selectedID, Indexes: indexes})
			if reply.Offline != nil && reply.Offline.Deleted > 0 {
				cmd.Printf("Deleted %d file(s). Device storage: %d/%d bytes used.\n",
					reply.Offline.Deleted, reply.Offline.Used, reply.Offline.Capacity)
			}
			return err
		}})
	root.AddCommand(offline)
	return root
}

func printStatus(cmd *cobra.Command, r response) {
	version := r.Firmware
	if version == "" {
		version = "unknown"
	}
	s := r.Status
	if r.Event != "" {
		cmd.Printf("%s %s: %s\n", r.Target.Transport, r.Target.ID, r.Event)
	}
	if r.Connection != "" {
		cmd.Printf("%s %s\tfirmware %s\t%s\n", r.Target.Transport, r.Target.ID, version, r.Connection)
		return
	}
	if r.Storage != nil {
		p := r.Storage
		cmd.Printf("%s %s\tstorage operation\t%d/%d bytes transferred\t%d/%d bytes used\n",
			r.Target.Transport, r.Target.ID, p.Received, p.Total, p.Used, p.Capacity)
		return
	}
	cmd.Printf("%s %s\t%s\tfirmware %s\t%s\t%d Hz, %d ch\t%d/%d/%d bytes played/loaded/total\t%d underruns\tUSB capture %t\n",
		r.Target.Transport, r.Target.ID, r.Target.Name, version, s.State, s.SampleRate, s.Channels, s.Played, s.Received, s.Total, s.Underruns, s.Capture)
	if olderFirmware(version) {
		cmd.Printf("Firmware update available: %s\n", cliVersion)
	}
}

func configureCommand(id *string) *cobra.Command {
	q := request{Command: "configure"}
	cmd := &cobra.Command{Use: "configure", Short: "Save the device name and microphone format together", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if q.Suffix != "" && !deviceSuffix.MatchString(q.Suffix) {
				return errors.New("name suffix must be 1–16 ASCII letters, digits, hyphens, or underscores")
			}
			if (q.Rate != 0 && !validSampleRate(q.Rate)) || q.Channels > 2 {
				return errors.New("choose a supported sample rate and one or two channels")
			}
			if q.Suffix == "" && q.Rate == 0 && q.Channels == 0 {
				return errors.New("specify --name, --sample-rate, or --channels")
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 30*time.Second)
			defer cancel()
			q.ID = *id
			reply, err := daemonRequest(ctx, q)
			if err == nil {
				if q.Restart {
					cmd.Printf("Saved settings and restarted %s %s\n", reply.Target.Transport, reply.Target.ID)
				} else {
					printStatus(cmd, reply)
				}
			}
			return err
		}}
	cmd.Flags().StringVar(&q.Suffix, "name", "", "Save a new device name suffix")
	cmd.Flags().Uint32Var(&q.Rate, "sample-rate", 0, "Microphone sample rate in Hz")
	cmd.Flags().Uint8Var(&q.Channels, "channels", 0, "Microphone channels (1 or 2)")
	cmd.Flags().BoolVar(&q.Restart, "restart", false, "Restart the device after saving")
	return cmd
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
	if mode == usb {
		targets, err := connectedTargets("")
		if err != nil {
			return err
		}
		for _, current := range targets {
			if current.Transport == bt && current.Serial == d.ID {
				return fmt.Errorf("device is already connected over Bluetooth as %s", current.ID)
			}
		}
	}
	result, err := startDaemon(cmd.Context(), d)
	if err != nil {
		if err.Error() != errDaemonBusy.Error() {
			return err
		}
		ctx, cancel := context.WithTimeout(cmd.Context(), 15*time.Second)
		defer cancel()
		result, err = daemonRequestTo(ctx, d, request{Command: "reconnect", ID: d.ID})
		if err != nil {
			return err
		}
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
