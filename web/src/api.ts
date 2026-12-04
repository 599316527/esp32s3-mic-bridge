import { z } from "zod";
import { decodeFirmwareVersion } from "./firmware-version";
import { messages } from "./i18n";
import { SAMPLE_RATE } from "./pcm";
import { LocalizedError } from "./ui-error";
import { connectUsb } from "./usb";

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
  readonly deviceId: string | undefined;
  readonly name: string | undefined;
  readonly firmwareVersion: string | undefined;
  readonly close: () => Promise<void>;
  readonly readStatus: () => Promise<DataView>;
  readonly writeCommand: (value: DataView<ArrayBuffer>) => Promise<void>;
  readonly writePacket: (packet: Uint8Array<ArrayBuffer>) => Promise<void>;
};

let bluetoothDevice: BluetoothDevice | undefined;
let connection: {
  readonly link: AudioLink;
  readonly lost: (reason?: ProtocolError) => void;
  readonly kind: ConnectionKind;
  readonly abort: AbortController;
} | undefined;
let queue: Promise<void> = Promise.resolve();

function operation<T>(work: (link: AudioLink) => Promise<T>): Promise<T> {
  const active = connection;
  const task = queue.then(async () => {
    if (!active || connection !== active) throw new ProtocolError(messages.errors.notConnected);
    const { signal } = active.abort;
    const timer = setTimeout(() => {
      if (connection !== active) return;
      active.lost(new ProtocolError(active.kind === "usb" ? messages.errors.usbTimeout : messages.errors.bluetoothTimeout));
      void active.link.close().catch(error => console.warn(error));
    }, 15000);
    const listener = new AbortController();
    try {
      const disconnected = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { signal: listener.signal });
      });
      return await Promise.race([disconnected, work(active.link)]);
    } catch (error) {
      if (connection === active && error instanceof DOMException &&
          (error.name === "NetworkError" || error.name === "NotFoundError")) {
        console.warn(error);
        active.lost(new ProtocolError(active.kind === "usb" ? messages.errors.usbTransferFailed : messages.errors.bluetoothTransferFailed));
        void active.link.close().catch(closeError => console.warn(closeError));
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

async function connectBluetooth(onDisconnect: () => void, verifyFirmware: (version: string | undefined) => void,
  rememberedOnly: boolean): Promise<AudioLink> {
  if (!("bluetooth" in navigator)) throw new ProtocolError(messages.errors.bluetoothUnavailable);
  if (rememberedOnly && !bluetoothDevice) throw new ProtocolError(messages.errors.notConnected);
  let device: BluetoothDevice;
  try {
    device = bluetoothDevice ?? await navigator.bluetooth.requestDevice({ filters: [{ services: [service] }] });
  } catch (error) {
    if ((error instanceof DOMException && error.name === "NotFoundError") ||
        (error instanceof Error && error.message === "User cancelled the requestDevice() chooser.")) {
      throw new ProtocolError(messages.errors.deviceChooserCancelled);
    }
    throw error;
  }
  bluetoothDevice = device;
  const gatt = device.gatt;
  if (!gatt) throw new ProtocolError(messages.errors.noGatt);
  const close = async (): Promise<void> => {
    device.removeEventListener("gattserverdisconnected", onDisconnect);
    gatt.disconnect();
  };
  try {
    const server = await gatt.connect();
    const remote = await server.getPrimaryService(service);
    const revision = await remote.getCharacteristic(uuid("5")).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "NotFoundError") return undefined;
      throw error;
    });
    const firmwareVersion = revision && decodeFirmwareVersion(await revision.readValue());
    verifyFirmware(firmwareVersion);
    const command = await remote.getCharacteristic(uuid("2"));
    const data = await remote.getCharacteristic(uuid("3"));
    const status = await remote.getCharacteristic(uuid("4"));
    device.addEventListener("gattserverdisconnected", onDisconnect, { once: true });
    return {
      deviceId: device.id, name: device.name, firmwareVersion, close,
      readStatus: () => status.readValue(),
      writeCommand: value => command.writeValueWithResponse(value),
      writePacket: packet => data.writeValueWithoutResponse(packet),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function connect(kind: ConnectionKind, onDisconnect: (reason?: string) => void, bundledVersion: string,
  rememberedOnly = false) {
  const lost = (reason?: ProtocolError) => {
    if (connection?.lost !== lost) return;
    const { abort } = connection;
    connection = undefined;
    abort.abort(reason ?? new ProtocolError(messages.errors.notConnected));
    onDisconnect(reason?.message);
  };
  const verifyFirmware = (version: string | undefined): void => {
    if (version && version.split(".")[0] !== bundledVersion.split(".")[0]) {
      throw new ProtocolError(messages.errors.firmwareIncompatible(version, bundledVersion));
    }
  };
  const open = kind === "usb" ? connectUsb : connectBluetooth;
  const link = await open(() => lost(), verifyFirmware, rememberedOnly);
  const active = { link, lost, kind, abort: new AbortController() };
  connection = active;
  try {
    const status = await readAudio();
    if ((status.mtu === 0) !== (kind === "usb")) throw new ProtocolError(messages.errors.protocolVersion);
    return { deviceId: link.deviceId, name: link.name, sampleRate: status.sampleRate, firmwareVersion: link.firmwareVersion };
  } catch (error) {
    if (connection === active) {
      connection = undefined;
      await link.close();
    }
    throw error;
  }
}

export function readAudio(): Promise<AudioStatus> {
  return operation(async link => decodeStatus(await link.readStatus()));
}

export async function control(action: "begin" | "play" | "stop" | "pause" | "resume" | "prefill", number: number): Promise<AudioStatus> {
  const value = new DataView(new ArrayBuffer(5));
  value.setUint8(0, { begin: 1, play: 2, stop: 3, pause: 4, resume: 5, prefill: 6 }[action]);
  value.setUint32(1, number, true);
  return operation(async link => {
    await link.writeCommand(value);
    const status = decodeStatus(await link.readStatus());
    if (status.result === 2) throw new ProtocolError(messages.errors.commandConflict);
    if (status.result !== 0) throw new ProtocolError(messages.errors.commandRejected);
    return status;
  });
}

export function sendPacket(packet: Uint8Array<ArrayBuffer>): Promise<void> {
  return operation(link => link.writePacket(packet));
}
