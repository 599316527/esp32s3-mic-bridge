package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

const publicFirmware = "https://micbridge.pages.dev"

type firmwareCatalog struct {
	Version string
	StickS3 *struct{ Version string }
	Pico    struct{ Version, SHA256 string }
}

type espImage struct {
	Version, Chip string
	Size          string `json:"flash_size"`
	Mode          string `json:"flash_mode"`
	Frequency     string `json:"flash_freq"`
	Parts         []struct {
		Address uint32
		Data    []byte
	}
}

func getFirmwareFile(ctx context.Context, source, name string, limit int64) ([]byte, error) {
	u, err := url.Parse(source)
	if err == nil && u.Host != "" && (u.Scheme == "https" || u.Scheme == "http") {
		if u.Scheme != "https" && u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" && u.Hostname() != "::1" {
			return nil, errors.New("use HTTPS or a local HTTP server for firmware")
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.JoinPath(name).String(), nil)
		if err != nil {
			return nil, err
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("download %s: %s", name, resp.Status)
		}
		return readFirmwareFile(resp.Body, name, limit)
	}
	file, err := os.Open(filepath.Join(source, name))
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return readFirmwareFile(file, name, limit)
}

func readFirmwareFile(r io.Reader, name string, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || int64(len(data)) > limit {
		return nil, fmt.Errorf("unexpected size for %s", name)
	}
	return data, nil
}

func readFirmwareCatalog(ctx context.Context, source string) (firmwareCatalog, error) {
	var catalog firmwareCatalog
	data, err := getFirmwareFile(ctx, source, "firmware-version.json", 4096)
	if err != nil {
		return catalog, err
	}
	if err := json.Unmarshal(data, &catalog); err != nil {
		return catalog, err
	}
	if _, valid := versionParts(catalog.Version); !valid || catalog.Pico.Version != catalog.Version || len(catalog.Pico.SHA256) != 64 ||
		(catalog.StickS3 != nil && catalog.StickS3.Version != catalog.Version) {
		return catalog, errors.New("invalid firmware catalog")
	}
	return catalog, nil
}

func validatePicoImage(uf2 []byte) error {
	const blockSize = 512
	const pageSize = 256
	if len(uf2) == 0 || len(uf2)%blockSize != 0 || len(uf2) > 4*1024*1024 {
		return errors.New("invalid Pico UF2 size")
	}
	le := binary.LittleEndian
	count := uint32(len(uf2) / blockSize)
	for i := uint32(0); i < count; i++ {
		block := uf2[i*blockSize:][:blockSize]
		if le.Uint32(block) != 0x0a324655 || le.Uint32(block[4:]) != 0x9e5d5157 ||
			le.Uint32(block[8:]) != 0x2000 || le.Uint32(block[12:]) != 0x10000000+i*pageSize ||
			le.Uint32(block[16:]) != pageSize || le.Uint32(block[20:]) != i || le.Uint32(block[24:]) != count ||
			le.Uint32(block[28:]) != 0xe48bff56 || le.Uint32(block[508:]) != 0x0ab16f30 {
			return fmt.Errorf("invalid RP2040 UF2 block %d", i)
		}
	}
	return nil
}

func readESPImage(ctx context.Context, source, version, filename string, flashMB uint32) (espImage, error) {
	var img espImage
	data, err := getFirmwareFile(ctx, source, filename, 22*1024*1024)
	if err != nil {
		return img, err
	}
	if err := json.Unmarshal(data, &img); err != nil {
		return img, err
	}
	if img.Version != version || img.Chip != "esp32s3" || img.Size != fmt.Sprintf("%dMB", flashMB) ||
		img.Mode != "dio" || img.Frequency != "80m" || len(img.Parts) != 3 {
		return img, errors.New("unexpected ESP32-S3 firmware manifest")
	}
	for i, part := range img.Parts {
		offsets := [...]uint32{0, 0x8000, 0x10000, flashMB * 1024 * 1024}
		if part.Address != offsets[i] || len(part.Data) == 0 || uint32(len(part.Data)) > offsets[i+1]-part.Address {
			return img, errors.New("unexpected ESP32-S3 firmware partition")
		}
	}
	return img, nil
}

func flashCommand() *cobra.Command {
	var source, port, bootSerial string
	var erase, manual bool
	cmd := &cobra.Command{Use: "flash <esp32s3|sticks3|pico>", Short: "Verify and flash the same firmware as the web app", Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			board := args[0]
			if board != "esp32s3" && board != "sticks3" && board != "pico" {
				return errors.New("choose esp32s3, sticks3, or pico")
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 60*time.Second)
			catalog, err := readFirmwareCatalog(ctx, source)
			cancel()
			if err != nil {
				return err
			}
			cmd.Printf("Firmware %s\n", catalog.Version)
			switch board {
			case "pico":
				if port != "" || manual {
					return errors.New("enter Pico BOOTSEL mode and optionally select --boot-serial")
				}
				return flashPico(cmd, source, catalog, bootSerial, erase)
			default:
				if port == "" || bootSerial != "" {
					return fmt.Errorf("specify the %s serial port with --port", board)
				}
				if board == "sticks3" && catalog.StickS3 == nil {
					return errors.New("StickS3 firmware is unavailable from this source")
				}
				return flashESP(cmd, source, board, catalog.Version, port, erase, manual)
			}
		}}
	cmd.Flags().StringVar(&source, "source", publicFirmware, "Firmware directory or URL")
	cmd.Flags().StringVar(&port, "port", "", "ESP32-S3 serial port")
	cmd.Flags().StringVar(&bootSerial, "boot-serial", "", "Pico BOOTSEL serial number")
	cmd.Flags().BoolVar(&erase, "erase-flash", false, "Erase all device settings and offline audio before flashing")
	cmd.Flags().BoolVar(&manual, "manual-boot", false, "Skip ESP32-S3 automatic bootloader entry")
	return cmd
}

func flashPico(cmd *cobra.Command, source string, catalog firmwareCatalog, serial string, erase bool) error {
	tool, err := exec.LookPath("picotool")
	if err != nil {
		return errors.New("install Raspberry Pi picotool and add it to PATH to flash a Pico")
	}
	ctx, cancel := context.WithTimeout(cmd.Context(), 60*time.Second)
	uf2, err := getFirmwareFile(ctx, source, "micbridge-rp2040.uf2", 4*1024*1024)
	cancel()
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(uf2)) != catalog.Pico.SHA256 {
		return errors.New("Pico firmware does not match the catalog checksum")
	}
	if err := validatePicoImage(uf2); err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "micbridge-pico-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	file := filepath.Join(dir, "micbridge-rp2040.uf2")
	if err := os.WriteFile(file, uf2, 0600); err != nil {
		return err
	}
	device := []string{"--vid", "0x2e8a", "--pid", "0x0003"}
	if serial != "" {
		device = append(device, "--ser", serial)
	}
	if erase {
		if err := runFlashTool(cmd, tool, append([]string{"erase", "--all"}, device...)...); err != nil {
			return err
		}
	}
	return runFlashTool(cmd, tool, append([]string{"load", file, "-v", "-x"}, device...)...)
}

var espPSRAM = regexp.MustCompile(`(?i)(embedded psram 8\s*mb|8\s*mb psram)`)
var espFlashSize = regexp.MustCompile(`(?i)detected flash size:\s*(\d+)\s*mb\b`)

func flashESP(cmd *cobra.Command, source, board, version, port string, erase, manual bool) error {
	tool, err := exec.LookPath("esptool")
	if err != nil {
		return errors.New("install esptool v5 and add it to PATH to flash an ESP32-S3")
	}
	filename, flashMB := "firmware.json", uint32(16)
	before, after, baud := "default-reset", "hard-reset", "460800"
	if board == "sticks3" {
		filename, flashMB = "firmware-sticks3.json", 8
		before, after, baud = "usb-reset", "watchdog-reset", "115200"
	}
	if manual {
		before, baud = "no-reset", "115200"
	}
	ctx, cancel := context.WithTimeout(cmd.Context(), 60*time.Second)
	img, err := readESPImage(ctx, source, version, filename, flashMB)
	cancel()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "micbridge-esp-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	base := []string{"--chip", "esp32s3", "--port", port, "--before", before}
	args := append(append([]string{}, base...), "--after", "no-reset", "flash-id")
	probe, err := exec.CommandContext(cmd.Context(), tool, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("identify ESP32-S3: %w\n%s", err, strings.TrimSpace(string(probe)))
	}
	flashSize := espFlashSize.FindStringSubmatch(string(probe))
	if !espPSRAM.Match(probe) || len(flashSize) == 0 || flashSize[1]+"MB" != img.Size ||
		(board == "sticks3" && !strings.Contains(string(probe), "ESP32-S3-PICO-1")) {
		return fmt.Errorf("expected a %s board with %d MB flash and 8 MB embedded PSRAM", board, flashMB)
	}
	args = append(base, "--after", after, "--baud", baud, "write-flash", "--flash-size", img.Size, "--flash-mode", img.Mode, "--flash-freq", img.Frequency)
	if erase {
		args = append(args, "--erase-all")
	}
	for i, part := range img.Parts {
		path := filepath.Join(dir, strconv.Itoa(i)+".bin")
		if err := os.WriteFile(path, part.Data, 0600); err != nil {
			return err
		}
		args = append(args, fmt.Sprintf("0x%x", part.Address), path)
	}
	return runFlashTool(cmd, tool, args...)
}

func runFlashTool(cmd *cobra.Command, tool string, args ...string) error {
	child := exec.CommandContext(cmd.Context(), tool, args...)
	child.Stdout, child.Stderr = cmd.OutOrStdout(), cmd.ErrOrStderr()
	if err := child.Run(); err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(tool), err)
	}
	return nil
}
