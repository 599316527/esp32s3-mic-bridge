import { z } from "zod";
import { decodeDeviceName, deviceNamePrefix, validDeviceSuffix } from "./device-name";
import type { DeviceName } from "./device-name";
import { decodeFirmwareVersion } from "./firmware-version";
import { messages } from "./i18n";
import { SAMPLE_RATE } from "./pcm";
import { LocalizedError } from "./ui-error";
import { chooseUsb, connectUsb } from "./usb";

const service = "83b90001-0c40-4b33-ae46-8a7b612bed12";
const uuid = (id: string): string => `83b9000${id}-0c40-4b33-ae46-8a7b612bed12`;
const states = ["idle", "buffering", "armed", "playing", "done", "failed", "paused"] as const;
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
  sampleRate: z.union([z.literal(SAMPLE_RATE), z.literal(48000)]),
  result: count.max(3),
  link_ready: z.boolean(),
}).readonly();
export type AudioStatus = z.infer<typeof audioSchema>;

export class ProtocolError extends LocalizedError {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "ProtocolError"; }
}

export function decodeStatus(view: DataView): AudioStatus {
  const version = view.byteLength === 40 ? view.getUint8(0) : 0;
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
    sampleRate: version === 6 ? linkParameter : SAMPLE_RATE,
    link_ready: view.getUint8(39) === 1,
    error: error === 1 ? messages.errors.underrun : error === 2 ? messages.errors.packetInvalid : "",
  });
  if (!result.success) throw new ProtocolError(messages.errors.protocolVersion, { cause: result.error });
  return result.data;
}

export type ConnectionKind = "bluetooth" | "usb";
type AudioLink = {
  readonly firmwareVersion: string | undefined;
  readonly close: (graceful?: boolean) => Promise<void>;
  readonly readStatus: () => Promise<DataView>;
  readonly readStreamRequest: () => Promise<DataView | undefined>;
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

export type AudioCommand = "begin" | "play" | "stop" | "pause" | "resume" | "prefill";

export type AudioConnection = {
  readonly sampleRate: number;
  readonly firmwareVersion: string | undefined;
  readonly deviceName: DeviceName | undefined;
  readonly rename: ((suffix: string) => Promise<DeviceName>) | undefined;
  readonly restart: (() => Promise<void>) | undefined;
  readonly readAudio: () => Promise<AudioStatus>;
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
    if ((error instanceof DOMException && error.name === "NotFoundError") ||
        (error instanceof Error && error.message === "User cancelled the requestDevice() chooser.")) {
      throw new ProtocolError(messages.errors.deviceChooserCancelled);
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
    device.addEventListener("gattserverdisconnected", onDisconnect, { once: true });
    return {
      firmwareVersion, close,
      readStatus: () => status.readValue(),
      async readStreamRequest() { return streamRequest?.readValue(); },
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
  bundledVersion: string, reconnect = false, onStreamRequest?: () => void): Promise<AudioConnection> {
  const abort = new AbortController();
  let queue: Promise<void> = Promise.resolve();
  let initialized = false;
  const lost = (reason?: ProtocolError): void => {
    if (abort.signal.aborted) return;
    abort.abort(reason ?? new ProtocolError(messages.errors.notConnected));
    if (initialized) onDisconnect(reason?.message);
  };
  const verifyFirmware = (version: string | undefined): void => {
    if (version && version.split(".")[0] !== bundledVersion.split(".")[0]) {
      throw new ProtocolError(messages.errors.firmwareIncompatible(version, bundledVersion));
    }
  };
  const link = target.kind === "usb"
    ? await connectUsb(target.device, lost, verifyFirmware, reconnect)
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

  const readAudio = () => operation(async () => decodeStatus(await link.readStatus()));
  const readStreamRequest = () => operation(async () => {
    const value = await link.readStreamRequest();
    if (!value) return undefined;
    if (value.byteLength !== 1) throw new ProtocolError(messages.errors.protocolVersion);
    return value.getUint8(0);
  });

  function watchStreamRequest(initial: number, start: () => void): void {
    let previous = initial;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      try {
        const current = await readStreamRequest();
        if (current !== undefined && current !== previous && !abort.signal.aborted) {
          previous = current;
          start();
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
    const streamRequest = onStreamRequest && await readStreamRequest();
    initialized = true;
    if (onStreamRequest && streamRequest !== undefined) watchStreamRequest(streamRequest, onStreamRequest);
    return {
      sampleRate: status.sampleRate, firmwareVersion: link.firmwareVersion, close, readAudio, deviceName, rename, restart,
      async control(action, argument) {
        const value = new DataView(new ArrayBuffer(5));
        value.setUint8(0, { begin: 1, play: 2, stop: 3, pause: 4, resume: 5, prefill: 6 }[action]);
        value.setUint32(1, argument, true);
        return operation(async () => {
          await link.writeCommand(value);
          const status = decodeStatus(await link.readStatus());
          if (status.result === 2) throw new ProtocolError(messages.errors.commandConflict);
          if (status.result !== 0) throw new ProtocolError(messages.errors.commandRejected);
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
