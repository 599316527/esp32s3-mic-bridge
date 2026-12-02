import { z } from "zod";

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
  mtu: z.number().int().min(23).max(517),
  result: count.max(3),
  link_ready: z.boolean(),
}).readonly();
export type AudioStatus = z.infer<typeof audioSchema>;

export class ProtocolError extends Error {
  constructor(message: string) { super(message); this.name = "ProtocolError"; }
}

export function decodeStatus(view: DataView): AudioStatus {
  if (view.byteLength !== 40 || view.getUint8(0) !== 5) {
    throw new ProtocolError("设备协议版本或状态长度不匹配，请更新固件与网页。");
  }
  const error = view.getUint8(38);
  return audioSchema.parse({
    state: states[view.getUint8(1)], usb_active: view.getUint8(2) === 1,
    result: view.getUint8(3), session: view.getUint32(4, true),
    total: view.getUint32(8, true), received: view.getUint32(12, true),
    played: view.getUint32(16, true), buffered: view.getUint32(20, true),
    capacity: view.getUint32(24, true), prefill: view.getUint32(28, true),
    underruns: view.getUint32(32, true), mtu: view.getUint16(36, true),
    link_ready: view.getUint8(39) === 1,
    error: error === 1 ? "音频预加载不足，正在等待续播。" :
      error === 2 ? "BLE 音频包顺序或长度错误，本次测试失败。" : "",
  });
}

let device: BluetoothDevice | undefined;
let controlCharacteristic: BluetoothRemoteGATTCharacteristic | undefined;
let dataCharacteristic: BluetoothRemoteGATTCharacteristic | undefined;
let statusCharacteristic: BluetoothRemoteGATTCharacteristic | undefined;
let queue: Promise<void> = Promise.resolve();

function operation<T>(work: () => Promise<T>): Promise<T> {
  const task = queue.then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          device?.gatt?.disconnect();
          reject(new ProtocolError("BLE 操作超时，请重新连接。"));
        }, 15000);
      })]);
    } finally { clearTimeout(timer); }
  });
  queue = task.then(() => undefined, () => undefined);
  return task;
}

export async function connect(onDisconnect: () => void): Promise<{ name: string | undefined; status: AudioStatus }> {
  if (!("bluetooth" in navigator)) throw new ProtocolError("请使用支持 Web Bluetooth 的 Chrome，并通过 localhost 或 HTTPS 打开网页。");
  if (device === undefined) {
    device = await navigator.bluetooth.requestDevice({ filters: [{ services: [service] }] });
    device.addEventListener("gattserverdisconnected", onDisconnect);
  }
  if (device.gatt === undefined) throw new ProtocolError("设备未提供 GATT 服务。");
  const server = await device.gatt.connect();
  const remote = await server.getPrimaryService(service);
  controlCharacteristic = await remote.getCharacteristic(uuid("2"));
  dataCharacteristic = await remote.getCharacteristic(uuid("3"));
  statusCharacteristic = await remote.getCharacteristic(uuid("4"));
  return { name: device.name, status: await readAudio() };
}

export function readAudio(): Promise<AudioStatus> {
  return operation(async () => {
    if (statusCharacteristic === undefined) throw new ProtocolError("请先连接 BLE 设备。");
    return decodeStatus(await statusCharacteristic.readValue());
  });
}

export async function control(action: "begin" | "play" | "stop" | "pause" | "resume" | "prefill", number: number): Promise<AudioStatus> {
  const value = new DataView(new ArrayBuffer(5));
  value.setUint8(0, { begin: 1, play: 2, stop: 3, pause: 4, resume: 5, prefill: 6 }[action]);
  value.setUint32(1, number, true);
  await operation(async () => {
    if (controlCharacteristic === undefined) throw new ProtocolError("请先连接 BLE 设备。");
    await controlCharacteristic.writeValueWithResponse(value);
  });
  return readAudio();
}

export function sendPacket(packet: Uint8Array<ArrayBuffer>): Promise<void> {
  return operation(async () => {
    if (dataCharacteristic === undefined) throw new ProtocolError("请先连接 BLE 设备。");
    await dataCharacteristic.writeValueWithoutResponse(packet);
  });
}
