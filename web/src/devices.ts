import { chooseDevice, connect, DeviceSelectionCancelled, IncompatibleFirmware } from "./api";
import type { AudioConnection, ConnectionKind, ConnectionTarget } from "./api";
import { deviceNamePrefix } from "./device-name";
import { feedback } from "./feedback";
import { messages } from "./i18n";
import type { AudioChannels, AudioFormat, ExpectedAudioFormat } from "./pcm";
import { LocalizedError, localizedMessage } from "./ui-error";
import { stopDevice } from "./upload";

export type Device = {
  readonly id: string;
  readonly kind: ConnectionKind;
  readonly name: string;
  readonly suffix: string | undefined;
  readonly supportsRestart: boolean;
  readonly supportsSampleRate: boolean;
  readonly supportsChannels: boolean;
  readonly supportsStorage: boolean;
  readonly board: "esp32s3" | "pico";
  readonly state: "connecting" | "online" | "offline" | "restarting";
  readonly error: string;
  readonly firmwareVersion: string | undefined;
  readonly sampleRate: number | undefined;
  readonly channels: AudioChannels | undefined;
};

export type DeviceState = {
  readonly devices: readonly Device[];
  readonly choosing: ConnectionKind | undefined;
};

type Entry = {
  readonly target: ConnectionTarget;
  readonly bundledVersion: string;
  device: Device;
  connection: AudioConnection | undefined;
  serial: string | undefined;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const reconnectDelays = [1000, 2000, 4000, 8000] as const;

export function createDevices(update: (state: DeviceState) => void, onLost: (device: Device) => void,
  onStreamRequest: () => void, onNextTrackRequest: () => void) {
  const entries = new Map<string, Entry>();
  const closing = new Set<string>();
  let choosing: ConnectionKind | undefined;
  let autoReconnect = true;

  const publish = (): void => update({
    devices: [...entries.values()].map(entry => entry.device), choosing,
  });

  function cancelRetry(entry: Entry): void {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.attempts = 0;
  }

  function schedule(entry: Entry): void {
    const delay = reconnectDelays[entry.attempts];
    if (!autoReconnect || entry.timer !== undefined || entry.device.state !== "offline" || delay === undefined) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.attempts++;
      void open(entry, true, true);
    }, delay);
  }

  function disconnect(entry: Entry, link: AudioConnection, reason = ""): void {
    if (entry.connection !== link) return;
    const restarting = entry.device.state === "restarting";
    entry.connection = undefined;
    entry.device = { ...entry.device, state: "offline", error: reason };
    if (!restarting) onLost(entry.device);
    publish();
    schedule(entry);
  }

  async function open(entry: Entry, reconnecting: boolean, automatic: boolean, expectedFormat?: ExpectedAudioFormat): Promise<void> {
    const { target } = entry;
    if (entries.get(target.id) !== entry || entry.device.state !== "offline") return;
    if (!automatic) cancelRetry(entry);
    entry.device = { ...entry.device, state: "connecting", error: "" };
    publish();
    try {
      const link = await connect(target, reason => disconnect(entry, link, reason),
        entry.bundledVersion, reconnecting, onStreamRequest, expectedFormat, onNextTrackRequest);
      const serial = link.deviceName?.serial ?? entry.serial;
      if (serial && [...entries.values()].some(other => other !== entry && other.serial === serial)) {
        await link.close();
        entries.delete(target.id);
        feedback.toast("info", messages.deviceAlreadyAdded);
        publish();
        return;
      }
      entry.serial = serial;
      entry.connection = link;
      cancelRetry(entry);
      entry.device = {
        ...entry.device, state: "online", firmwareVersion: link.firmwareVersion, sampleRate: link.sampleRate,
        name: link.deviceName ? deviceNamePrefix + link.deviceName.suffix : entry.device.name,
        suffix: link.deviceName?.suffix,
        supportsRestart: !!link.restart,
        supportsSampleRate: link.supportsSampleRate,
        supportsChannels: link.supportsChannels, channels: link.channels,
        supportsStorage: !!link.offline,
      };
      publish();
    } catch (error) {
      const fallback = target.kind === "usb" ? messages.errors.usbConnectFailed : messages.errors.bluetoothConnectFailed;
      entry.device = { ...entry.device, state: "offline", error: localizedMessage(error, fallback) };
      publish();
      if (error instanceof IncompatibleFirmware) {
        feedback.alert({ title: messages.errors.firmwareIncompatibleTitle, message: error.message });
      } else if (!expectedFormat && (!automatic || entry.attempts >= reconnectDelays.length)) {
        feedback.toast("error", entry.device.error);
      } else if (automatic) {
        schedule(entry);
      }
    }
  }

  async function add(kind: ConnectionKind, bundledVersion: string, single = false): Promise<void> {
    if (choosing) return;
    choosing = kind;
    publish();
    try {
      const target = await chooseDevice(kind);
      if (single) {
        for (const [id, entry] of entries) {
          if (id !== target.id && entry.device.state === "offline") {
            cancelRetry(entry);
            entries.delete(id);
          }
        }
      }
      const existing = entries.get(target.id);
      if (existing) {
        if (existing.device.state === "offline") await open(existing, true, false);
        else feedback.toast("info", messages.deviceAlreadyAdded);
        return;
      }
      const usbSerial = target.kind === "usb" ? target.device.serialNumber?.toUpperCase() : undefined;
      const alternate = [...entries.values()].some(({ target: added, device, serial }) => {
        if (usbSerial && serial === usbSerial) return true;
        if (device.suffix !== undefined) return false;
        if (added.kind === target.kind || added.name !== target.name) return false;
        const usb = target.kind === "usb" ? target : added.kind === "usb" ? added : undefined;
        return usb?.device.vendorId === 0x303a && /^MicBridge-[0-9A-F]{4}$/.test(target.name);
      });
      if (closing.has(target.id) || alternate) {
        feedback.toast("info", messages.deviceAlreadyAdded);
        return;
      }
      const entry: Entry = {
        target, bundledVersion, attempts: 0, timer: undefined, connection: undefined,
        serial: usbSerial,
        device: {
          id: target.id, kind, name: target.name, state: "offline", error: "",
          suffix: undefined, board: target.kind === "usb" && target.device.vendorId === 0xcafe ? "pico" : "esp32s3",
          firmwareVersion: undefined, sampleRate: undefined, channels: undefined,
          supportsRestart: false, supportsSampleRate: false, supportsChannels: false, supportsStorage: false,
        },
      };
      entries.set(target.id, entry);
      await open(entry, false, false);
    } catch (error) {
      const fallback = kind === "usb" ? messages.errors.usbConnectFailed : messages.errors.bluetoothConnectFailed;
      feedback.toast(error instanceof DeviceSelectionCancelled ? "info" : "error", localizedMessage(error, fallback));
    } finally {
      choosing = undefined;
      publish();
    }
  }

  async function remove(id: string): Promise<void> {
    const entry = entries.get(id);
    if (!entry || entry.device.state === "connecting" || entry.device.state === "restarting") return;
    cancelRetry(entry);
    entries.delete(id);
    closing.add(id);
    const { connection } = entry;
    entry.connection = undefined;
    publish();
    try {
      if (connection) {
        try {
          await stopDevice(connection);
        } finally {
          await connection.close();
        }
      }
    } catch (error) {
      console.warn(error);
    } finally {
      closing.delete(id);
    }
  }

  async function rename(id: string, suffix: string): Promise<void> {
    const entry = entries.get(id);
    const link = entry?.connection;
    if (!entry || !link?.rename) throw new LocalizedError(messages.deviceRename.unavailable);
    const saved = await link.rename(suffix);
    if (entries.get(id) !== entry || entry.connection !== link) return;
    entry.device = { ...entry.device, name: deviceNamePrefix + saved.suffix, suffix: saved.suffix };
    publish();
  }

  async function setFormat(id: string, format: AudioFormat): Promise<void> {
    const entry = entries.get(id);
    const link = entry?.connection;
    if (!entry || !link?.supportsSampleRate) throw new LocalizedError(messages.deviceSampleRate.unavailable);
    if (link.channels !== format.channels && !link.supportsChannels) throw new LocalizedError(messages.deviceChannels.unavailable);
    if (link.sampleRate === format.sampleRate && link.channels === format.channels) return;
    entry.connection = undefined;
    entry.device = { ...entry.device, state: "connecting", error: "" };
    publish();
    try {
      if (link.supportsChannels) await link.control("format", format.channels << 16 | format.sampleRate);
      else await link.control("sampleRate", format.sampleRate);
    } catch (error) {
      entry.connection = link;
      entry.device = { ...entry.device, state: "online" };
      try {
        await link.readAudio();
        publish();
      } catch {
        disconnect(entry, link);
      }
      throw error;
    }
    if (entry.target.kind === "bluetooth") {
      entry.connection = link;
      entry.device = { ...entry.device, state: "online", sampleRate: link.sampleRate, channels: link.channels };
      publish();
      return;
    }
    await link.close().catch(error => console.warn(error));
    entry.device = { ...entry.device, state: "offline" };
    await open(entry, true, false, link.supportsChannels ? format : { sampleRate: format.sampleRate });
  }

  async function restart(id: string): Promise<boolean> {
    const entry = entries.get(id);
    const link = entry?.connection;
    if (!entry || !link?.restart || entry.device.state !== "online") return false;
    entry.device = { ...entry.device, state: "restarting", error: "" };
    publish();
    try {
      await link.restart();
    } catch (error) {
      if (entry.connection === link) {
        entry.device = { ...entry.device, state: "online", error: localizedMessage(error, messages.deviceRestart.failed) };
        publish();
        feedback.toast("error", entry.device.error);
      }
      return false;
    }
    try {
      await link.close();
    } catch (error) {
      console.warn(error);
    } finally {
      disconnect(entry, link);
    }
    return true;
  }

  return {
    add, remove, rename, restart, setFormat,
    connection: (id: string) => entries.get(id)?.connection,
    reconnect(id: string) {
      const entry = entries.get(id);
      if (!entry) return;
      return open(entry, true, false);
    },
    setAutoReconnect(enabled: boolean) {
      autoReconnect = enabled;
      for (const entry of entries.values()) {
        cancelRetry(entry);
        if (enabled) schedule(entry);
      }
    },
  };
}
