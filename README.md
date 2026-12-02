# MicBridge · ESP32-S3 USB 音频设备

Current firmware for the YD-ESP32-S3:

The product name is MicBridge. Bluetooth uses `MicBridge-XXXX` and USB
audio uses `BridgeMic-XXXX`. Both names end in the last four characters of the
device's USB serial number, in uppercase hexadecimal.

- 16 MB Quad SPI Flash, 8 MB Octal PSRAM.
- UART0 console at 115200 baud through the COM Type-C port.
- USB Audio Class 2 microphone: 16 kHz, mono, PCM16 on the native USB port.
- A localhost browser page converts audio to 16 kHz mono and streams PCM over BLE.
- A 4 MB PSRAM ring buffer with a selectable 3–30 second prebuffer; playback advances
  independently of whether the computer is capturing the USB microphone.
- No router credentials, network authentication, or additional modules are needed.
- Startup logs show the ESP-IDF version and detected memory sizes.
- PSRAM is tested during startup. The GPIO48 RGB LED is red while stopped,
  paused, or waiting to play, blue while preloading or recovering from an
  underrun, and green during playback.

Connect the native USB data port to use `BridgeMic-XXXX` on macOS.
Playback uses a 1 ms device clock independent of USB
capture. USB audio reaches the computer while its host polls the microphone;
opening, stopping, or closing the recording application no longer changes the
device playback timeline. A BLE delivery underrun pauses playback and shows a
warning; playback resumes automatically after the selected duration of audio load.

## Use

1. Keep COM connected for power/flashing/logs; connect the native USB port to the
   computer running the recording application.
2. Build and flash below, then run `sh scripts/serve.sh` and open
   **http://localhost:18765** in desktop Chrome.
3. Click **连接蓝牙设备** and select **MicBridge-XXXX** to open the playlist.
   If the device disconnects, use the reconnect button in the banner.
4. Add local audio files and drag the handles to reorder them. The first track
   preloads automatically. Use the settings menu to set the preload duration
   or turn on playlist looping.
5. Select **BridgeMic-XXXX** with the matching suffix in the recording application.
6. Click the play icon. Tracks play in order, with pause/resume controls. After a
   selected audio prebuffer (3–30 seconds), playback advances on the
   board's 16 kHz clock whether or not the computer opens the USB microphone.
   USB audio reaches the computer while its host requests microphone packets.
   Keep the page open and the computer awake. Stop returns playback to the start of the list.

The board uses a custom GATT service. Pairing through the OS Bluetooth speaker
settings is unnecessary. The page needs Web Bluetooth and localhost/HTTPS.
The USB input stays silent outside playback. Audio is stored only in the 4 MB
PSRAM ring; files larger than the ring are supported by continuous flow control.
16 kHz PCM16 needs 32,000 payload bytes/s. Resampling retains duration and pitch
while removing frequencies above the 8 kHz Nyquist limit. Stereo is averaged to mono.
The Mac keeps its existing network; firmware does not enable Wi-Fi.

## Build with Docker

Requires a running Docker engine. The build script uses the official
`espressif/idf:v5.5.1` image and targets `esp32s3`.

```sh
sh scripts/build.sh
```

Firmware and flashing arguments are generated in `build/`.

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
and `0004` (status). All multi-byte integers and PCM samples are little endian.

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
