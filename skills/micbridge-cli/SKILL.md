---
name: micbridge-cli
description: 介绍已下载的 micbridge 命令行工具的用法。适用于在 macOS 或 Windows 上通过 USB 或蓝牙发现和连接 MicBridge 设备、向设备推送音频、控制推流或排查相关问题。
---

# MicBridge CLI 使用说明

MicBridge 将电脑上的音频送到开发板，再从开发板的原生 USB 口以麦克风信号输出。在录音应用中选择 `BridgeMic-XXXX`，其中 `XXXX` 是开发板序列号后四位。

## 下载并运行 CLI

按操作系统和处理器架构（amd64 或 arm64）选择对应的 CLI 压缩包。[从 GitHub Releases 下载 MicBridge CLI](https://github.com/599316527/esp32s3-mic-bridge/releases)

在终端中进入二进制所在目录。如果下载的是压缩包，先解压。

- macOS 用 `./micbridge --help`。若终端提示文件没有执行权限，先运行 `chmod +x ./micbridge`。
- Windows 用 PowerShell 运行 `.\micbridge.exe --help`。

下文以 `micbridge` 表示可执行文件，可按系统替换为 `./micbridge` 或 `.\micbridge.exe`。

## 选择链路和设备

| 链路 | 接线和用途 | 默认音频格式 | `DEVICE ID` |
| --- | --- | --- | --- |
| `usb` | 推流和录音在同一台电脑。用 USB 数据线连接开发板 | ESP32-S3 为 48 kHz 双声道，RP2040 为 16 kHz 双声道 | 完整 USB 序列号 |
| `bt` | 电脑通过 BLE 推流。把开发板标有 USB 的 Type-C 口接到录音设备 | 16 kHz 单声道 | macOS 上是 UUID，Windows 上是蓝牙地址 |

先运行 `micbridge devices usb` 或 `micbridge devices bt`，从对应结果的 `DEVICE ID` 列取值。`micbridge devices` 扫描两种链路。

- `micbridge pair usb DEVICE_ID` 验证目标并保存该链路的默认设备，之后可用 `micbridge connect usb` 连接。
- `micbridge connect usb DEVICE_ID` 可直接连接指定设备。连接蓝牙时，把上述命令里的 `usb` 换成 `bt`。
- CLI 在后台保留一条活动连接。切换链路或设备前运行 `micbridge disconnect`。`micbridge -s DEVICE_ID status` 要求当前连接匹配给出的 ID。

## 推流和控制

用 `micbridge rename pico` 保存设备名称后缀，重启开发板后更新系统里的设备名称。
用 `micbridge sample-rate 24000` 设置当前链路的麦克风采样率。可选值为
`16000`、`24000`、`32000`、`48000`。用 `micbridge channels 1` 设置单声道，
或用 `micbridge channels 2` 设置双声道。蓝牙与 USB 分别保存设置。

输入格式为 PCM16 WAV。需要转换时，可用 FFmpeg 输出新文件：

```sh
ffmpeg -i "input.mp3" -ac 2 -ar 48000 -c:a pcm_s16le "audio-48k.wav"
ffmpeg -i "input.mp3" -ac 1 -ar 16000 -c:a pcm_s16le "audio-16k.wav"
```

连接后用 `micbridge status` 查看采样率和声道数，选择格式一致的 WAV 文件。例如，48 kHz 双声道时运行 `micbridge stream "audio-48k.wav" --preload 3`。`push` 是 `stream` 的别名。预加载默认 3 秒，可设 3–30 秒，实际预加载受设备缓冲容量限制。推流命令持续到设备处理结束，可在另一个终端执行：

| 命令 | 作用 |
| --- | --- |
| `micbridge status` | 查看连接设备、固件版本、当前状态、采样率、声道数、已输出字节数和欠载次数 |
| `micbridge pause` / `micbridge resume` | 暂停或继续当前推流 |
| `micbridge stop` | 结束当前推流并保留连接 |

## 下载到设备

先连接设备并停止推流。使用 `micbridge download --sample-rate 48000 --channels 2 a.wav b.wav`
将 PCM16 WAV 写入设备。文件的采样率和声道数要与参数一致。文件按顺序写入，最后一首仅写入剩余空间可容纳的部分。
默认追加，也可显式指定 `--append`。使用 `--overwrite` 从头写入并覆盖设备中的离线音频。
执行 `micbridge disconnect` 后，按 ESP32-S3 的 BOOT 或 Pico 的 BOOTSEL 播放或暂停离线音频。
| `micbridge disconnect` | 释放设备连接 |

## 常见问题

- USB 列表为空时，检查 USB 线是否支持数据传输。ESP32-S3 需要接标有 USB 的接口，COM 口用于烧录和日志。
- 连接被占用时，按实际情况释放浏览器里的设备连接，或用 `micbridge disconnect` 释放 CLI 的活动连接后重试。macOS 蓝牙扫描被拒绝时，检查终端的蓝牙权限。
- `USB capture false` 表示录音端当前未采集。用 `status` 中的状态和已输出字节数判断推流进度，录音端则在应用中选择 `BridgeMic-XXXX`。
