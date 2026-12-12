import { z } from "zod";
import { decodeDeviceName, deviceNamePrefix, validDeviceSuffix } from "./device-name";
import type { DeviceName } from "./device-name";
import { decodeFirmwareVersion } from "./firmware-version";
import { messages } from "./i18n";
import { SAMPLE_RATE } from "./pcm";
import type { AudioChannels, AudioFormat, ExpectedAudioFormat } from "./pcm";
import { isDeviceSelectionCancelled, LocalizedError } from "./ui-error";
import { chooseUsb, connectUsb, usbPayloadBytes } from "./usb";
import { decodeStorage, offlineOpusFlag } from "./offline-transfer";
import type { OfflineDevice } from "./offline-transfer";

const service = "83b90001-0c40-4b33-ae46-8a7b612bed12";
const uuid = (id: string): string => `83b9000${id}-0c40-4b33-ae46-8a7b612bed12`;
const states = ["idle", "buffering", "armed", "playing", "done", "failed", "paused"] as const;
export const audioStatusBytes = 40;
export const sampleRates = [SAMPLE_RATE, 24000, 32000, 48000] as const;
const count = z.number().int().nonnegative();
const audioSchema = z.object({
  session: count,
  state: z.enum(states),
  error: z.string(),
  total: count,
  received: count,
  played: count,
  buffered: count,
  capacity: count.positive(),
  prefill: count.positive(),
  underruns: count,
  usb_active: z.boolean(),
  mtu: z.union([z.literal(0), z.number().int().min(23).max(517)]),
  sampleRate: z.union([z.literal(16000), z.literal(24000), z.literal(32000), z.literal(48000)]),
  result: count.max(3),
  link_ready: z.boolean(),
}).readonly();
export type AudioStatus = z.infer<typeof audioSchema>;

export class ProtocolError extends LocalizedError {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "ProtocolError"; }
}

export class DeviceSelectionCancelled extends ProtocolError {}
export class IncompatibleFirmware extends ProtocolError {}

export function decodeStatus(view: DataView, bluetoothRate: number = SAMPLE_RATE): AudioStatus {
  const version = view.byteLength === audioStatusBytes ? view.getUint8(0) : 0;
  if (version !== 5 && version !== 6) {
    throw new ProtocolError(messages.errors.protocolVersion);
  }
  const error = view.getUint8(38);
  const linkParameter = view.getUint16(36, true);
  const result = audioSchema.safeParse({
    state: states[view.getUint8(1)], usb_active: view.getUint8(2) === 1,
    result: view.getUint8(3), session: view.getUint32(4, true),
    total: view.getUint32(8, true), received: view.getUint32(12, true),
    played: view.getUint32(16, true), buffered: view.getUint32(20, true),
    capacity: view.getUint32(24, true), prefill: view.getUint32(28, true),
    underruns: view.getUint32(32, true), mtu: version === 6 ? 0 : linkParameter,
    sampleRate: version === 6 ? linkParameter : bluetoothRate,
    link_ready: view.getUint8(39) === 1,
    error: error === 1 ? messages.errors.underrun : error === 2 ? messages.errors.packetInvalid : "",
  });
  if (!result.success) throw new ProtocolError(messages.errors.protocolVersion, { cause: result.error });
  return result.data;
}

export type ConnectionKind = "bluetooth" | "usb";
type AudioLink = {
  readonly firmwareVersion: string | undefined;
  readonly audioAck?: BluetoothRemoteGATTCharacteristic | undefined;
  readonly close: (graceful?: boolean) => Promise<void>;
  readonly readStatus: () => Promise<DataView>;
  readonly readProfile: () => Promise<DataView | undefined>;
  readonly readChannels: () => Promise<AudioChannels | undefined>;
  readonly readStreamRequest: () => Promise<DataView | undefined>;
  readonly readNextTrackRequest: () => Promise<DataView | undefined>;
  readonly readStore: () => Promise<DataView | undefined>;
  readonly readStoreSegments: (sector: number) => Promise<DataView | undefined>;
  readonly writeStore: (value: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly writeCommand: (value: DataView<ArrayBuffer>) => Promise<void>;
  readonly writePacket: (packet: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly readName: () => Promise<DataView | undefined>;
  readonly writeName: (value: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly supportsRestart: () => Promise<boolean>;
  readonly restart: () => Promise<void>;
};

export type ConnectionTarget =
  | { readonly kind: "bluetooth"; readonly id: string; readonly name: string; readonly device: BluetoothDevice }
  | { readonly kind: "usb"; readonly id: string; readonly name: string; readonly device: USBDevice };

export type AudioCommand = "begin" | "beginOpus" | "play" | "stop" | "pause" | "resume" | "prefill" | "sampleRate" | "format";

export type AudioConnection = AudioFormat & {
  readonly supportsSampleRate: boolean;
  readonly supportsChannels: boolean;
  readonly firmwareVersion: string | undefined;
  readonly deviceName: DeviceName | undefined;
  readonly rename: ((suffix: string) => Promise<DeviceName>) | undefined;
  readonly restart: (() => Promise<void>) | undefined;
  readonly offline?: OfflineDevice | undefined;
  readonly readAudio: () => Promise<AudioStatus>;
  readonly waitForAudioAck?: ((session: number, received: number, signal: AbortSignal) => Promise<AudioStatus>) | undefined;
  readonly control: (action: AudioCommand, argument: number) => Promise<AudioStatus>;
  readonly sendPacket: (packet: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly close: () => Promise<void>;
};

export async function chooseDevice(kind: ConnectionKind): Promise<ConnectionTarget> {
  try {
    if (kind === "usb") {
      const device = await chooseUsb();
      const serial = device.serialNumber;
      if (!serial) throw new ProtocolError(messages.errors.usbDeviceMissing);
      const productSuffix = device.productName?.startsWith("BridgeMic-") ? device.productName.slice("BridgeMic-".length) : "";
      return {
        kind, device, id: `usb:${device.vendorId}:${device.productId}:${serial}`,
        name: deviceNamePrefix + (validDeviceSuffix(productSuffix) ? productSuffix : serial.slice(-4).toUpperCase()),
      };
    }
    const bluetooth = navigator.bluetooth;
    if (!bluetooth) throw new ProtocolError(messages.errors.bluetoothUnavailable);
    const device = await bluetooth.requestDevice({ filters: [{ services: [service] }] });
    return { kind, device, id: `bluetooth:${device.id}`, name: device.name || "MicBridge" };
  } catch (error) {
    if (isDeviceSelectionCancelled(error)) {
      throw new DeviceSelectionCancelled(messages.errors.deviceChooserCancelled);
    }
    throw error;
  }
}

async function connectBluetooth(device: BluetoothDevice, onDisconnect: () => void,
  verifyFirmware: (version: string | undefined) => void): Promise<AudioLink> {
  const gatt = device.gatt;
  if (!gatt) throw new ProtocolError(messages.errors.noGatt);
  const close = async (): Promise<void> => {
    device.removeEventListener("gattserverdisconnected", onDisconnect);
    gatt.disconnect();
  };
  try {
    const server = await gatt.connect();
    const remote = await server.getPrimaryService(service);
    const optionalCharacteristic = (id: string) => remote.getCharacteristic(uuid(id)).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "NotFoundError") return undefined;
      throw error;
    });
    const revision = await optionalCharacteristic("5");
    const firmwareVersion = revision && decodeFirmwareVersion(await revision.readValue());
    verifyFirmware(firmwareVersion);
    const command = await remote.getCharacteristic(uuid("2"));
    const data = await remote.getCharacteristic(uuid("3"));
    const status = await remote.getCharacteristic(uuid("4"));
    const name = await optionalCharacteristic("6");
    const restart = await optionalCharacteristic("7");
    const streamRequest = await optionalCharacteristic("8");
    const nextTrackRequest = await optionalCharacteristic("e");
    const profile = await optionalCharacteristic("9");
    const channels = await optionalCharacteristic("b");
    const store = await optionalCharacteristic("c");
    const storeSegments = await optionalCharacteristic("d");
    let audioAck = await optionalCharacteristic("a");
    if (audioAck) {
      try {
        await audioAck.startNotifications();
      } catch (error) {
        if (!gatt.connected || !(error instanceof DOMException)) throw error;
        console.warn(error);
        audioAck = undefined;
      }
    }
    device.addEventListener("gattserverdisconnected", onDisconnect, { once: true });
    return {
      firmwareVersion, close, audioAck,
      readStatus: () => status.readValue(),
      async readProfile() { return profile?.readValue(); },
      async readChannels() {
        const value = await channels?.readValue();
        if (!value) return undefined;
        const count = value.byteLength === 1 && value.getUint8(0);
        if (count !== 1 && count !== 2) throw new ProtocolError(messages.errors.protocolVersion);
        return count;
      },
      async readStreamRequest() { return streamRequest?.readValue(); },
      async readNextTrackRequest() { return nextTrackRequest?.readValue(); },
      async readStore() { return store?.readValue(); },
      async readStoreSegments(sector) {
        if (!storeSegments) return undefined;
        await storeSegments.writeValueWithResponse(Uint8Array.of(sector & 0xff, sector >> 8));
        return storeSegments.readValue();
      },
      async writeStore(value) {
        if (!store) throw new ProtocolError(messages.deviceDownload.unavailable);
        try {
          await store.writeValueWithResponse(value);
        } catch (error) {
          if (!gatt.connected) throw error;
          throw new ProtocolError(messages.deviceDownload.failed, { cause: error });
        }
      },
      writeCommand: value => command.writeValueWithResponse(value),
      writePacket: packet => data.writeValueWithoutResponse(packet),
      supportsRestart: async () => !!restart,
      async restart() {
        if (!restart) throw new ProtocolError(messages.deviceRestart.unavailable);
        try {
          await restart.writeValueWithResponse(Uint8Array.of(1));
        } catch (error) {
          if (!gatt.connected) throw error;
          throw new ProtocolError(messages.deviceRestart.failed, { cause: error });
        }
      },
      async readName() { return name?.readValue(); },
      async writeName(value) {
        if (!name) throw new ProtocolError(messages.deviceRename.unavailable);
        try {
          await name.writeValueWithResponse(value);
        } catch (error) {
          if (!gatt.connected) throw error;
          throw new ProtocolError(messages.deviceRename.failed, { cause: error });
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function connect(target: ConnectionTarget, onDisconnect: (reason?: string) => void,
  bundledVersion: string, reconnect = false, onStreamRequest?: () => void,
  expectedFormat?: ExpectedAudioFormat, onNextTrackRequest?: () => void): Promise<AudioConnection> {
  const abort = new AbortController();
  let queue: Promise<void> = Promise.resolve();
  let initialized = false;
  let configuredRate: number | undefined;
  let channels: AudioChannels = 1;
  const lost = (reason?: ProtocolError): void => {
    if (abort.signal.aborted) return;
    abort.abort(reason ?? new ProtocolError(messages.errors.notConnected));
    if (initialized) onDisconnect(reason?.message);
  };
  const verifyFirmware = (version: string | undefined): void => {
    if (version && version.split(".")[0] !== bundledVersion.split(".")[0]) {
      throw new IncompatibleFirmware(messages.errors.firmwareIncompatible(version, bundledVersion));
    }
  };
  const link: AudioLink = target.kind === "usb"
    ? await connectUsb(target.device, lost, verifyFirmware, reconnect, expectedFormat)
    : await connectBluetooth(target.device, lost, verifyFirmware);

  const close = async (graceful = true): Promise<void> => {
    const connected = !abort.signal.aborted;
    abort.abort(new ProtocolError(messages.errors.notConnected));
    await link.close(graceful && connected);
  };

  function operation<T>(work: () => Promise<T>): Promise<T> {
    const task = queue.then(async () => {
      abort.signal.throwIfAborted();
      const timer = setTimeout(() => {
        lost(new ProtocolError(target.kind === "usb" ? messages.errors.usbTimeout : messages.errors.bluetoothTimeout));
        void close(false).catch(error => console.warn(error));
      }, 15000);
      const listener = new AbortController();
      try {
        const disconnected = new Promise<never>((_, reject) => {
          abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { signal: listener.signal });
        });
        return await Promise.race([disconnected, work()]);
      } catch (error) {
        if (!abort.signal.aborted && error instanceof DOMException &&
            (error.name === "NetworkError" || error.name === "NotFoundError")) {
          lost(new ProtocolError(target.kind === "usb" ? messages.errors.usbTransferFailed : messages.errors.bluetoothTransferFailed));
          void close(false).catch(closeError => console.warn(closeError));
        }
        throw error;
      } finally {
        clearTimeout(timer);
        listener.abort();
      }
    });
    queue = task.then(() => undefined, () => undefined);
    return task;
  }

  const readAudio = () => operation(async () => decodeStatus(await link.readStatus(), configuredRate));
  const audioAck = link.audioAck;
  const waitForAudioAck = audioAck ? async (session: number, received: number, signal: AbortSignal): Promise<AudioStatus> => {
    const pending = AbortSignal.any([signal, abort.signal]);
    pending.throwIfAborted();
    const latest = (): AudioStatus | undefined => {
      const value = audioAck.value;
      if (!value) return undefined;
      const status = decodeStatus(value, configuredRate);
      return status.session === session && (status.received > received || status.state === "failed")
        ? status : undefined;
    };
    const current = latest();
    if (current) return current;
    const listener = new AbortController();
    const notified = await new Promise<AudioStatus | undefined>((resolve, reject) => {
      const timer = setTimeout(() => resolve(undefined), 80);
      audioAck.addEventListener("characteristicvaluechanged", () => {
        try {
          const status = latest();
          if (status) resolve(status);
        } catch (error) {
          reject(error);
        }
      }, { signal: listener.signal });
      pending.addEventListener("abort", () => reject(pending.reason), { once: true, signal: listener.signal });
      listener.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }).finally(() => listener.abort());
    return notified ?? readAudio();
  } : undefined;
  const readButton = (read: AudioLink["readStreamRequest"]) => operation(async () => {
    const value = await read();
    if (!value) return undefined;
    if (value.byteLength !== 1) throw new ProtocolError(messages.errors.protocolVersion);
    return value.getUint8(0);
  });

  function watchButton(initial: number, read: AudioLink["readStreamRequest"], action: () => void): void {
    let previous = initial;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      try {
        const current = await readButton(read);
        if (current !== undefined && current !== previous && !abort.signal.aborted) {
          previous = current;
          action();
        }
      } catch (error) {
        if (!abort.signal.aborted) console.warn(error);
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => void poll(), 500);
      }
    };
    timer = setTimeout(() => void poll(), 500);
    abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  try {
    const status = await readAudio();
    if ((status.mtu === 0) !== (target.kind === "usb")) throw new ProtocolError(messages.errors.protocolVersion);
    const profile = await operation(link.readProfile);
    const rate = profile && sampleRates.find(rate => profile.byteLength === 3 && profile.getUint16(0, true) === rate);
    if (profile && rate === undefined) throw new ProtocolError(messages.errors.protocolVersion);
    configuredRate = rate ?? status.sampleRate;
    const supportedChannels = await operation(link.readChannels);
    channels = supportedChannels ?? 1;
    const deviceName = decodeDeviceName(await operation(link.readName));
    const restart = await operation(link.supportsRestart) ? () => operation(link.restart) : undefined;
    const rename = deviceName ? (suffix: string) => operation(async () => {
      if (!validDeviceSuffix(suffix)) throw new ProtocolError(messages.deviceRename.invalid);
      await link.writeName(Uint8Array.from(suffix, character => character.charCodeAt(0)));
      const saved = decodeDeviceName(await link.readName());
      if (saved?.serial !== deviceName.serial || saved.suffix !== suffix) {
        throw new ProtocolError(messages.deviceRename.failed);
      }
      return saved;
    }) : undefined;
    const streamRequest = onStreamRequest && await readButton(link.readStreamRequest);
    const nextTrackRequest = onNextTrackRequest && await readButton(link.readNextTrackRequest);
    const rawStorage = await operation(link.readStore);
    const offline: OfflineDevice | undefined = rawStorage?.byteLength === 20 && rawStorage.getUint32(0, true) > 0 ? {
      read: () => operation(async () => decodeStorage(await link.readStore())),
      readSegments: sector => operation(() => link.readStoreSegments(sector)),
      command: (opcode, format, bytes, compressed, name) => operation(async () => {
        const command = new Uint8Array(format && bytes !== undefined ? 9 + (name?.length ?? 0) : 1);
        command[0] = opcode;
        if (format && bytes !== undefined) {
          const data = new DataView(command.buffer);
          data.setUint32(1, format.channels << 16 | format.sampleRate | (compressed ? offlineOpusFlag : 0), true);
          data.setUint32(5, bytes, true);
          if (name) command.set(name, 9);
        }
        await link.writeStore(command);
        return decodeStorage(await link.readStore());
      }),
      delete: (offset, revision) => operation(async () => {
        const command = new Uint8Array(9);
        const view = new DataView(command.buffer);
        command[0] = 6;
        view.setUint32(1, offset, true);
        view.setUint32(5, revision, true);
        await link.writeStore(command);
        return decodeStorage(await link.readStore());
      }),
      async append(data, bytes, update) {
        const usb = target.kind === "usb";
        const payload = usb ? usbPayloadBytes : Math.min(504, (await readAudio()).mtu - 8);
        if (payload < 1) throw new ProtocolError(messages.deviceDownload.failed);
        for (let offset = 0; offset < bytes;) {
          const length = Math.min(payload, bytes - offset);
          const packet = new Uint8Array(length + (usb ? 8 : 5));
          const view = new DataView(packet.buffer);
          if (usb) {
            view.setUint32(0, 0xffffffff, true);
            view.setUint32(4, offset, true);
            packet.set(data.subarray(offset, offset + length), 8);
            await operation(async () => {
              await link.writePacket(packet);
              const deadline = performance.now() + 3000;
              while (true) {
                const status = decodeStorage(await link.readStore());
                if (status.result || status.total !== bytes || status.received > offset + length) break;
                if (status.received === offset + length) return;
                if (performance.now() >= deadline) break;
                await new Promise(resolve => setTimeout(resolve, 10));
              }
              throw new ProtocolError(messages.deviceDownload.failed);
            });
          } else {
            packet[0] = 4;
            view.setUint32(1, offset, true);
            packet.set(data.subarray(offset, offset + length), 5);
            await operation(() => link.writeStore(packet));
          }
          offset += length;
          update(offset);
        }
      },
    } : undefined;
    initialized = true;
    if (onStreamRequest && streamRequest !== undefined) {
      watchButton(streamRequest, link.readStreamRequest, onStreamRequest);
      if (target.kind === "usb") {
        globalThis.window?.addEventListener("pagehide", event => {
          void close().catch(error => console.warn(error)).finally(() => {
            if (event.persisted) onDisconnect();
          });
        }, { once: true, signal: abort.signal });
      }
    }
    if (onNextTrackRequest && nextTrackRequest !== undefined) {
      watchButton(nextTrackRequest, link.readNextTrackRequest, onNextTrackRequest);
    }
    return {
      get sampleRate() { return configuredRate ?? status.sampleRate; },
      get channels() { return channels; },
      supportsSampleRate: !!profile,
      supportsChannels: supportedChannels !== undefined,
      firmwareVersion: link.firmwareVersion, close, readAudio, waitForAudioAck, deviceName, rename, restart, offline,
      async control(action, argument) {
        const nextRate = action === "format" ? argument & 0xffff : action === "sampleRate" ? argument : undefined;
        const nextChannels = action === "format" ? argument >>> 16 : channels;
        if (nextChannels !== 1 && nextChannels !== 2) throw new ProtocolError(messages.errors.commandRejected);
        const value = new DataView(new ArrayBuffer(5));
        value.setUint8(0, { begin: channels === 2 ? 9 : 1, play: 2, stop: 3, pause: 4, resume: 5,
          prefill: 6, sampleRate: 7, format: 8, beginOpus: 10 }[action]);
        value.setUint32(1, argument, true);
        return operation(async () => {
          await link.writeCommand(value);
          const response = await link.readStatus();
          const bluetoothRate = target.kind === "bluetooth" ? nextRate ?? configuredRate : undefined;
          const status = decodeStatus(response, bluetoothRate);
          if (status.result === 2) throw new ProtocolError(messages.errors.commandConflict);
          if (status.result !== 0) throw new ProtocolError(messages.errors.commandRejected);
          if (bluetoothRate !== undefined) configuredRate = bluetoothRate;
          if (target.kind === "bluetooth") channels = nextChannels;
          return status;
        });
      },
      sendPacket: packet => operation(() => link.writePacket(packet)),
    };
  } catch (error) {
    await close(false);
    throw error;
  }
}
