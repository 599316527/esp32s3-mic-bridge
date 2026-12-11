package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/spf13/cobra"
)

type preferences struct {
	Playlist      []string `json:"playlist"`
	Loop          bool     `json:"loop"`
	Compress      bool     `json:"compress"`
	AutoReconnect bool     `json:"autoReconnect"`
	Notifications bool     `json:"notifications"`
}

func loadJSON(path string, data any) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return json.NewDecoder(file).Decode(data)
}

func saveJSON(path string, data any) error {
	file, err := os.CreateTemp(filepath.Dir(path), "micbridge-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(data)
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func preferencesPath() (string, error) {
	root, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, "micbridge")
	return filepath.Join(dir, "preferences.json"), os.MkdirAll(dir, 0700)
}

func loadPreferences() (preferences, error) {
	prefs := preferences{AutoReconnect: true, Notifications: true}
	path, err := preferencesPath()
	if err != nil {
		return prefs, err
	}
	err = loadJSON(path, &prefs)
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	return prefs, err
}

func playlistIndex(arg string, count int) (int, error) {
	n, err := strconv.Atoi(arg)
	if err != nil || n < 1 || n > count {
		return 0, fmt.Errorf("invalid playlist number %q", arg)
	}
	return n - 1, nil
}

func playlistCommand(selectedID *string) *cobra.Command {
	root := &cobra.Command{Use: "playlist", Short: "Manage the saved streaming playlist"}
	for _, action := range []struct {
		use  string
		help string
		args cobra.PositionalArgs
	}{
		{"add <audio-file>...", "Add local audio files to the playlist", cobra.MinimumNArgs(1)},
		{"list", "Show files in playback order", cobra.NoArgs},
		{"remove <number>...", "Remove files by their playlist numbers", cobra.MinimumNArgs(1)},
		{"move <from> <to>", "Change the position of a file", cobra.ExactArgs(2)},
		{"clear", "Empty the playlist", cobra.NoArgs},
		{"play", "Stream the saved playlist", cobra.NoArgs},
		{"preload", "Load the first file and wait for resume", cobra.NoArgs},
	} {
		root.AddCommand(&cobra.Command{Use: action.use, Short: action.help, Args: action.args, RunE: func(cmd *cobra.Command, args []string) error {
			prefs, err := loadPreferences()
			if err != nil {
				return err
			}
			switch cmd.Name() {
			case "add":
				for _, arg := range args {
					name, err := filepath.Abs(arg)
					if err != nil {
						return err
					}
					info, err := os.Stat(name)
					if err != nil {
						return err
					}
					if !info.Mode().IsRegular() {
						return fmt.Errorf("not an audio file: %s", arg)
					}
					prefs.Playlist = append(prefs.Playlist, name)
				}
			case "list":
				for i, file := range prefs.Playlist {
					cmd.Printf("%d\t%q\n", i+1, file)
				}
				return nil
			case "remove":
				remove := make(map[int]bool)
				for _, arg := range args {
					index, err := playlistIndex(arg, len(prefs.Playlist))
					if err != nil {
						return err
					}
					remove[index] = true
				}
				kept := make([]string, 0, len(prefs.Playlist)-len(remove))
				for i, file := range prefs.Playlist {
					if !remove[i] {
						kept = append(kept, file)
					}
				}
				prefs.Playlist = kept
			case "move":
				from, err := playlistIndex(args[0], len(prefs.Playlist))
				if err != nil {
					return err
				}
				to, err := playlistIndex(args[1], len(prefs.Playlist))
				if err != nil {
					return err
				}
				file := prefs.Playlist[from]
				prefs.Playlist = slices.Insert(slices.Delete(prefs.Playlist, from, from+1), to, file)
			case "clear":
				prefs.Playlist = nil
			case "play", "preload":
				return runQueue(cmd, *selectedID, prefs.Playlist, 1, prefs.Loop, cmd.Name() == "preload", prefs.Compress)
			}
			path, err := preferencesPath()
			if err != nil {
				return err
			}
			return saveJSON(path, prefs)
		}})
	}
	return root
}

func settingsCommand() *cobra.Command {
	return &cobra.Command{Use: "settings [loop|compression|auto-reconnect|notifications] [on|off]", Short: "Show or save streaming preferences",
		Args: cobra.MaximumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			prefs, err := loadPreferences()
			if err != nil {
				return err
			}
			if len(args) == 0 {
				cmd.Printf("loop: %t\ncompression: %t\nauto-reconnect: %t\nnotifications: %t\n",
					prefs.Loop, prefs.Compress, prefs.AutoReconnect, prefs.Notifications)
				return nil
			}
			if len(args) != 2 || (args[1] != "on" && args[1] != "off") {
				return errors.New("use settings <loop|compression|auto-reconnect|notifications> <on|off>")
			}
			switch args[0] {
			case "loop":
				prefs.Loop = args[1] == "on"
			case "compression":
				prefs.Compress = args[1] == "on"
			case "auto-reconnect":
				prefs.AutoReconnect = args[1] == "on"
			case "notifications":
				prefs.Notifications = args[1] == "on"
			default:
				return fmt.Errorf("unknown preference %q", args[0])
			}
			path, err := preferencesPath()
			if err != nil {
				return err
			}
			return saveJSON(path, prefs)
		}}
}

func playbackTargets(id string) ([]target, error) {
	targets, err := connectedTargets(id)
	if err != nil {
		return nil, err
	}
	if len(targets) == 0 {
		targets = []target{{}}
	}
	return targets, nil
}

func runQueue(cmd *cobra.Command, id string, files []string, preload uint32, loop, waitForPlay, compress bool) error {
	if len(files) == 0 {
		return errors.New("the playlist is empty")
	}
	targets, err := playbackTargets(id)
	if err != nil {
		return err
	}
	command := streamCommand(compress)
	for {
		for _, path := range files {
			if waitForPlay {
				cmd.Printf("Loading %q; run micbridge resume to start\n", filepath.Base(path))
			} else {
				cmd.Printf("Streaming %q\n", filepath.Base(path))
			}
			q := request{Command: command, ID: id, Path: path, Preload: preload, WaitForPlay: waitForPlay}
			finished := playWithEvents(cmd, targets, q)
			waitForPlay = false
			stopped := false
			var failure error
			for _, result := range finished {
				if result.err != nil {
					failure = errors.Join(failure, result.err)
				} else {
					printStatus(cmd, result.reply)
					stopped = stopped || result.reply.Status.State == idle
				}
			}
			if failure != nil || stopped {
				return failure
			}
		}
		if !loop {
			return nil
		}
	}
}

func streamCommand(compress bool) string {
	if compress {
		return "stream-opus"
	}
	return "stream"
}

func playWithEvents(cmd *cobra.Command, targets []target, q request) []deviceResult {
	prefs, err := loadPreferences()
	if err != nil || !prefs.Notifications {
		return eachDevice(cmd.Context(), targets, q)
	}
	done := make(chan []deviceResult, 1)
	go func() { done <- eachDevice(cmd.Context(), targets, q) }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	events := make(map[string]string)
	for {
		select {
		case result := <-done:
			return result
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(cmd.Context(), 500*time.Millisecond)
			for _, result := range eachDevice(ctx, targets, request{Command: "events", ID: q.ID}) {
				r := result.reply
				if r.Event != "" && events[r.Target.ID] != r.Event {
					cmd.PrintErrf("%s %s: %s\n", r.Target.Transport, r.Target.ID, r.Event)
					events[r.Target.ID] = r.Event
				}
			}
			cancel()
		}
	}
}

type deviceResult struct {
	reply response
	err   error
}

func eachDevice(ctx context.Context, targets []target, q request) []deviceResult {
	results := make([]deviceResult, len(targets))
	var wg sync.WaitGroup
	for i, selected := range targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			reply, err := daemonRequestTo(ctx, selected, q)
			if err == nil && q.Command == "disconnect" {
				err = waitForDisconnect(ctx, selected)
			}
			if err != nil && selected.ID != "" {
				err = fmt.Errorf("%s %s: %w", selected.Transport, selected.ID, err)
			}
			results[i] = deviceResult{reply, err}
		}()
	}
	wg.Wait()
	return results
}

func controlDevices(cmd *cobra.Command, id, action string) error {
	ctx, cancel := context.WithTimeout(cmd.Context(), 20*time.Second)
	defer cancel()
	targets, err := playbackTargets(id)
	if err != nil {
		return err
	}
	var failure error
	for _, result := range eachDevice(ctx, targets, request{Command: action, ID: id}) {
		if result.err != nil {
			failure = errors.Join(failure, result.err)
		} else if action == "disconnect" {
			cmd.Printf("Disconnected %s %s\n", result.reply.Target.Transport, result.reply.Target.ID)
		} else {
			printStatus(cmd, result.reply)
		}
	}
	return failure
}
