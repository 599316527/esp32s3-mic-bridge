import { control, ProtocolError, readAudio, sendPacket } from "./api";
import type { AudioStatus } from "./api";

export type PreparedAudio = {
  readonly session: number;
  readonly offset: number;
  readonly payload: number;
  readonly prefillSeconds: number;
};

async function transferUntil(pcm: ArrayBuffer, prepared: PreparedAudio, limit: number,
  signal: AbortSignal, update: (status: AudioStatus) => void): Promise<void> {
  let offset = prepared.offset;
  let status = await readAudio();
  while (offset < limit) {
    signal.throwIfAborted();
    if (status.session !== prepared.session || status.state === "failed" || status.state === "idle") {
      throw new ProtocolError(status.error || "播放会话已被停止或替换。");
    }
    const available = status.capacity - status.buffered;
    const end = Math.min(limit, offset + available, offset + prepared.payload * 24);
    if (end === offset) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      status = await readAudio();
      update(status);
      continue;
    }
    while (offset < end) {
      signal.throwIfAborted();
      const size = Math.min(prepared.payload, end - offset);
      const packet = new Uint8Array(size + 8);
      const header = new DataView(packet.buffer);
      header.setUint32(0, prepared.session, true);
      header.setUint32(4, offset, true);
      packet.set(new Uint8Array(pcm, offset, size), 8);
      await sendPacket(packet);
      offset += size;
    }
    const deadline = performance.now() + 5000;
    do {
      signal.throwIfAborted();
      status = await readAudio();
      if (status.result !== 0 || status.state === "failed" || status.session !== prepared.session) {
        throw new ProtocolError(status.error || "BLE 数据被设备拒绝，本次测试失败。");
      }
      if (status.received === offset) break;
      if (performance.now() > deadline) throw new ProtocolError("BLE 接收确认超时，请停止后重试。");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    } while (true);
    update(status);
  }
}

export async function prepare(pcm: ArrayBuffer, prefillSeconds: number, signal: AbortSignal,
  update: (status: AudioStatus) => void): Promise<PreparedAudio> {
  signal.throwIfAborted();
  await control("prefill", prefillSeconds);
  signal.throwIfAborted();
  let status = await control("begin", pcm.byteLength);
  const linkDeadline = performance.now() + 15000;
  while (!status.link_ready) {
    signal.throwIfAborted();
    if (performance.now() > linkDeadline) throw new ProtocolError("BLE 连接参数协商超时，请重新连接。");
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    status = await readAudio();
  }
  const prepared = {
    session: status.session,
    offset: 0,
    payload: Math.floor((Math.min(512, status.mtu - 3) - 8) / 2) * 2,
    prefillSeconds,
  };
  signal.throwIfAborted();
  update(status);
  await transferUntil(pcm, prepared, Math.min(pcm.byteLength, status.prefill), signal, update);
  return { ...prepared, offset: Math.min(pcm.byteLength, status.prefill), prefillSeconds };
}

export async function play(pcm: ArrayBuffer, prepared: PreparedAudio, signal: AbortSignal,
  update: (status: AudioStatus) => void): Promise<void> {
  signal.throwIfAborted();
  const status = await control("play", prepared.session);
  signal.throwIfAborted();
  update(status);
  await transferUntil(pcm, prepared, pcm.byteLength, signal, update);
}
