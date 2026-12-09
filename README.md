# MicBridge · USB Audio Bridge

MicBridge is an open-source hardware audio bridge that appears as a USB
microphone to a phone or computer. It feeds dumped audio as-is into a recording
app for replay tests, avoiding the voices and room noise a phone can pick up
when recording from computer speakers. Flash the MicBridge firmware onto a
[YD-ESP32-S3](https://github.com/vcc-gnd/YD-ESP32-S3/tree/main) or a Raspberry Pi
Pico (RP2040), connect the board to the recording device with a USB data cable,
then use the web app to stream audio to MicBridge.

| Board | Control connection | USB microphone output |
| --- | --- | --- |
| ESP32-S3 | USB or Bluetooth LE | 48 kHz over USB, 16 kHz over Bluetooth, mono |
| RP2040 | USB | 16 kHz mono |

### ESP32-S3 hardware

Bluetooth uses `MicBridge-XXXX` and USB
audio uses `BridgeMic-XXXX`. Both names end in the last four characters of the
device's USB serial number, in uppercase hexadecimal.

- 16 MB Quad SPI Flash, 8 MB Octal PSRAM.
- UART0 console at 115200 baud through the COM Type-C port.
- USB Audio Class 2 microphone and mono PCM16 transfer at 16 kHz in Bluetooth mode and 48 kHz in USB mode.
- A 4 MB PSRAM ring buffer with a selectable 3–30 second prebuffer; playback advances
  independently of whether the computer is capturing the USB microphone.
- No router credentials, network authentication, or additional modules are needed.
- Startup logs show the ESP-IDF version and detected memory sizes.
- PSRAM is tested during startup. The GPIO48 RGB LED is off when disconnected
  or stopped, dim green when connected or paused, and pulses green while
  streaming. Losing the connection during a stream makes it pulse red.

Connect the native USB data port to use `BridgeMic-XXXX` on macOS.
Playback uses a 1 ms device clock independent of USB
capture. USB audio reaches the computer while its host polls the microphone;
opening, stopping, or closing the recording application no longer changes the
device playback timeline. A delivery underrun pauses playback and shows a
warning; playback resumes automatically after the selected duration of audio load.

The ESP32-S3 starts in Bluetooth/USB streaming mode. With the board running,
hold **BOOT** for one second to switch to USB speaker mode. The RGB LED
flashes purple three times, then stays dim purple and pulses when speaker
audio is present. After USB reconnects, select
**BridgeIn-XXXX** as the computer's audio output and **BridgeMic-XXXX** as
the recording input. The board routes the speaker audio into the microphone at
48 kHz mono. Hold **BOOT** again to return to Bluetooth/USB streaming.
With the web app connected over Bluetooth or USB, tap **BOOT** to start, pause,
or resume streaming the current track. The RGB LED turns white for one second.

## Use

1. Connect the board's USB data port to the computer running the recording
   application. On ESP32-S3, use the COM port for flashing and logs.
2. Build the project, run `sh scripts/serve.sh`, and open
   **http://localhost:18765** in desktop Chrome or Edge. To flash the board,
   use [the RP2040 instructions](#build-and-flash-rp2040) or the ESP32-S3
   **Flash firmware** button on the home screen.
3. Choose **Connect via USB** if the browser and recording app are on the same computer.
   Use a data cable on the board's **USB** port. The browser sends audio and the
   recording app receives it through the same cable. On ESP32-S3, choose
   **Connect via Bluetooth** and select **MicBridge-XXXX** when the browser is on a separate device. Use the device
   button in the banner to reconnect over the selected connection.
   When changing modes, the microphone temporarily disconnects and returns at the new rate.
4. Add local audio files and drag the handles to reorder them. The first track
   preloads automatically. Use the settings menu to turn on playlist looping.
5. Select **BridgeMic-XXXX** with the matching suffix in the recording application.
6. Click the play icon once 3 seconds are loaded, or once the whole track is
   loaded if it is shorter. While waiting to start, the page keeps preloading
   until the entire track is loaded or the device buffer is full. Tracks play in
   order at the selected mode's sample rate, with
   pause and resume controls, whether or not the computer opens the USB microphone.
   USB audio reaches the computer while its host requests microphone packets.
   Keep the page open and the computer awake. Stop returns playback to the start of the list.

The ESP32-S3 uses a custom GATT service. Pairing through the OS Bluetooth speaker
settings is unnecessary. The page requires localhost or HTTPS and either WebUSB
or Web Bluetooth. The firmware accepts one playback session at a time.
The USB input stays silent outside playback. The audio ring buffer uses 4 MB of
PSRAM on ESP32-S3 and 192,000 bytes of RAM on RP2040. Files larger than the ring
are supported by continuous flow control. A 16 kHz stream needs 32,000 payload
bytes/s and a 48 kHz stream needs 96,000 payload bytes/s. The browser resamples
to the device's rate and averages stereo to mono.
The Mac keeps its existing network; firmware does not enable Wi-Fi.

## CLI for macOS and Windows

Build the single `micbridge` executable with Go and the Xcode command line
tools. It uses the built-in macOS USB and Bluetooth frameworks at runtime.

```sh
sh scripts/build-cli.sh
./build/micbridge devices usb
./build/micbridge pair usb <usb-serial>
./build/micbridge connect usb
./build/micbridge status
./build/micbridge stream ./audio-48k.wav
./build/micbridge disconnect
```

Build the Windows x64 executable with `sh scripts/build-cli.sh windows`.
Copy `build/micbridge.exe` to Windows and run it from PowerShell:

```powershell
.\micbridge.exe devices usb
.\micbridge.exe pair usb <usb-serial>
.\micbridge.exe connect usb
.\micbridge.exe status
.\micbridge.exe stream .\audio-48k.wav
.\micbridge.exe disconnect
```

Use the board's USB data port. Windows uses the firmware's
WinUSB interface for USB and the system Bluetooth LE adapter for Bluetooth.

For Bluetooth LE, run `micbridge devices bt`, then `micbridge pair bt
<device-id>` and `micbridge connect bt`. Use the ID from the scan output:
a Bluetooth UUID on macOS or a Bluetooth address on Windows.
`pair` saves a default device for that transport. You can
also connect directly with `micbridge connect <bt|usb> <device-id>`.
Allow your terminal to use Bluetooth in macOS privacy settings if prompted.

The CLI holds one connection in a background process until you run
`micbridge disconnect`. Use `micbridge -s <device-id> status` to require a
specific active device. With USB, release the device in the browser first so
the CLI can claim the data interface.

`stream` (alias `push`) accepts mono PCM16 WAV at the connected device's sample
rate. Use a 16 kHz WAV for RP2040 and run `micbridge status` to check the rate.
Streaming starts after preloading and runs until the device finishes. Use
`--preload 3` to set the preload duration (3–30 seconds, capped at 6 on RP2040).
Run `pause`, `resume`, `stop`, or `status` from another shell during a stream.

## Build with Docker

Requires a running Docker engine. The build script uses `espressif/idf:v5.5.1`
for ESP32-S3 and Pico SDK 2.2.0 for Raspberry Pi Pico.

```sh
sh scripts/build.sh
```

Firmware is generated in `build/`. The build also packages
`web/dist/firmware.json` for ESP32-S3 and `web/dist/micbridge-rp2040.uf2`
for Raspberry Pi Pico. `web/dist/firmware-version.json` describes both images.

## Build and flash RP2040

```sh
sh scripts/build-rp2040.sh
```

The Docker build uses Pico SDK 2.2.0 and produces
`build/rp2040/pico/micbridge_rp2040.uf2` for Raspberry Pi Pico. For another
RP2040 board supported by the Pico SDK, pass its board name as the script's
first argument.

Hold **BOOTSEL** while plugging the board into the computer. Copy the UF2 file
to the **RPI-RP2** drive, or use `picotool load -v -x
build/rp2040/pico/micbridge_rp2040.uf2` from the command line in BOOTSEL mode.
After the board restarts, choose **Connect via USB** in the web app and select
**BridgeMic-XXXX** as the recording input. The USB interface uses TinyUSB's
development vendor ID (`cafe:4030`).

## Flash in the browser

Run `sh scripts/serve.sh` and open **http://localhost:18765** in desktop Chrome
or Edge. Click **Flash firmware** in the top-right corner of the MicBridge home screen.

- **ESP32-S3 N16R8**. Connect the COM Type-C port with a USB data cable, choose
  **ESP32-S3**, then choose the serial port under **Select port and flash**.
- **Raspberry Pi Pico (RP2040)**. Hold **BOOTSEL** while connecting the USB data
  cable. Choose **Raspberry Pi Pico**, click **Select Pico and flash**, then
  select **RP2 Boot**. On Windows, direct WebUSB flashing requires WinUSB on
  **RP2 Boot (Interface 1)**.

Keep the cable connected until the page reports completion.

## Flash from macOS

Connect the board's COM Type-C port. Install the host-side flashing tools:

```sh
uv venv .venv
uv pip install --python .venv/bin/python -r requirements-tools.txt
sh scripts/flash.sh
```

The default port is `/dev/cu.wchusbserial5D330483301`. To use another port:

```sh
sh scripts/flash.sh /dev/cu.wchusbserialYOUR_DEVICE
```

If automatic download mode fails, hold BOOT, tap RST, then release BOOT.

## Monitor

```sh
.venv/bin/python -m serial.tools.miniterm /dev/cu.wchusbserial5D330483301 115200 --raw
```

Press RST to see startup logs. Exit miniterm with Ctrl+]. Close the monitor
before flashing again.

Requirements are in `requirement.md`. Run buffer and PCM tests with:

```sh
sh scripts/test.sh
```

For a real BLE-to-USB sample comparison, use a 16 kHz mono PCM16 WAV:

```sh
uv run tests/ble_capture.py /absolute/path/reference.wav
```

Close the browser's BLE connection first. Results and captured WAV are written
to `build/ble-capture.json` and `build/ble-capture.wav`. The verifier captures
float32 to avoid PortAudio's default integer-conversion dithering, and compares
all samples exactly against PCM16 divided by 32768. It checks sequence continuity,
sample count and sample values, rather than relying only on firmware counters.

## BLE protocol v5

Service UUID: `83b90001-0c40-4b33-ae46-8a7b612bed12`.
Characteristics use the same suffix, with `0002` (control), `0003` (data),
`0004` (status), and `0005` (firmware version, read-only UTF-8).
All multi-byte integers and PCM samples are little endian.

| Characteristic | Operation | Value |
| --- | --- | --- |
| Control | Write with response | 5 bytes: opcode u8, argument u32 |
| Data | Write without response | session u32, PCM byte offset u32, even-length PCM16 payload |
| Status | Read | 40-byte status, layout below |

Control opcodes: 1 begins a session (argument: total PCM bytes, even, 1..INT32_MAX);
2 starts playback after prebuffering; 3 stops; 4 pauses; 5 resumes (each takes the session);
6 sets the prebuffer duration in seconds (3..30) before a session begins.
Beginning while a session is active is rejected. Status reports the new session ID.
Only one BLE connection is supported. No pairing, encryption or authorization is
configured: use in a controlled local test environment.

| Offset | Type | Field |
| --- | --- | --- |
| 0 | u8 | Version, 5: 16 kHz mono PCM16; playback independent of USB capture |
| 1 | u8 | State: idle=0, buffering=1, armed=2, playing=3, done=4, failed=5, paused=6 |
| 2 | u8 | USB capture active, 0/1 |
| 3 | u8 | Last write result: OK=0, invalid=1, conflict=2, full=3 |
| 4, 8, 12, 16 | u32 each | Session, total bytes, received bytes, played bytes |
| 20, 24, 28, 32 | u32 each | Buffered bytes, capacity, prebuffer bytes, underruns |
| 36 | u16 | Negotiated ATT MTU |
| 38 | u8 | Notice: none=0, buffering after underrun=1, rejected packet failure=2 |
| 39 | u8 | Link parameter requests complete, 0/1 |

Wait for link setup, then send at most 24 packets per burst. Each value is at
most `min(MTU-3, 512)` bytes including its 8-byte header. Read status until
`received` acknowledges the burst before sending another. Write completion alone
does not acknowledge peripheral reception. Bound this wait; stop on any rejection,
session change or playback failure. Never send more than the reported free buffer.
The firmware requests 251-byte link packets, 2M PHY, and a 15 ms connection interval
in separate steps to avoid colliding with the central's initial negotiation.
The central ultimately selects connection parameters.

## WebUSB protocol

On the same composite device as the UAC2 microphone, claim the vendor-specific
interface (class `ff`, subclass `42`, protocol `01`, hex). On that interface,
vendor control request `0x40` (IN) reads status version 6. The status uses the
same layout with the current microphone sample rate at offset 36, where BLE
reports MTU. On ESP32-S3, request `0x43` (OUT, no payload) selects 48 kHz mode
while idle. The RP2040 reports a fixed 16 kHz rate.
Request `0x44` (IN, up to 32 bytes) reads the firmware version as UTF-8.
If the rate changes, reopen the device with the same serial number after it
enumerates again. Request `0x41` (OUT) writes the same 5-byte command. Check
the result in status after each command.

Write 4096-byte frames to bulk OUT endpoint 2. Each frame begins with the session,
PCM byte offset and PCM payload length (all little-endian u32). The payload
follows, up to 4084 bytes, with zero padding to the end of the frame. Pace
transfers using the reported free space and acknowledged byte offset.
