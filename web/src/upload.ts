import { ProtocolError } from "./api";
import type { AudioConnection, AudioStatus } from "./api";
import { messages } from "./i18n";
import { usbPayloadBytes } from "./usb";

export type PreparedAudio = {
  readonly session: number;
  readonly offset: number;
  readonly payload: number;
  readonly preloadLimit: number;
  readonly sourceOffset: number;
};

async function transferUntil(device: AudioConnection, pcm: ArrayBuffer, prepared: PreparedAudio, limit: number,
  signal: AbortSignal, update: (status: AudioStatus) => void, keepLoading = () => true): Promise<number> {
  let offset = prepared.offset;
  if (offset >= limit || !keepLoading()) return offset;
  const audio = new Uint8Array(pcm, prepared.sourceOffset);
  let status = await device.readAudio();
  while (offset < limit && keepLoading()) {
    signal.throwIfAborted();
    if (status.session !== prepared.session || status.state === "failed" || status.state === "idle") {
      throw new ProtocolError(status.error || messages.errors.sessionStopped);
    }
    const available = status.capacity - status.buffered;
    const end = Math.min(limit, offset + available, offset + prepared.payload * 24);
    if (end === offset) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      status = await device.readAudio();
      update(status);
      continue;
    }
    while (offset < end && keepLoading()) {
      signal.throwIfAborted();
      const size = Math.min(prepared.payload, end - offset);
      const packet = new Uint8Array(size + 8);
      const header = new DataView(packet.buffer);
      header.setUint32(0, prepared.session, true);
      header.setUint32(4, offset, true);
      packet.set(audio.subarray(offset, offset + size), 8);
      await device.sendPacket(packet);
      offset += size;
    }
    const deadline = performance.now() + 5000;
    do {
      signal.throwIfAborted();
      status = await device.readAudio();
      if (status.result !== 0 || status.state === "failed" || status.session !== prepared.session) {
        throw new ProtocolError(status.error || messages.errors.packetRejected);
      }
      if (status.received === offset) break;
      if (performance.now() > deadline) throw new ProtocolError(messages.errors.receiveTimeout);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    } while (true);
    update(status);
  }
  return offset;
}

export async function prepare(device: AudioConnection, pcm: ArrayBuffer, prefillSeconds: number, signal: AbortSignal,
  update: (status: AudioStatus) => void, sourceOffset = 0): Promise<PreparedAudio> {
  signal.throwIfAborted();
  await device.control("prefill", prefillSeconds);
  signal.throwIfAborted();
  let status = await device.readAudio();
  const linkDeadline = performance.now() + 15000;
  while (!status.link_ready) {
    signal.throwIfAborted();
    if (performance.now() > linkDeadline) throw new ProtocolError(messages.errors.negotiationTimeout);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    status = await device.readAudio();
  }
  signal.throwIfAborted();
  const total = pcm.byteLength - sourceOffset;
  status = await device.control("begin", total);
  const prepared = {
    session: status.session,
    offset: 0,
    payload: status.mtu === 0 ? usbPayloadBytes : Math.floor((Math.min(512, status.mtu - 3) - 8) / 2) * 2,
    preloadLimit: Math.min(total, status.capacity),
    sourceOffset,
  };
  signal.throwIfAborted();
  update(status);
  const offset = await transferUntil(device, pcm, prepared, Math.min(total, status.prefill), signal, update);
  return { ...prepared, offset };
}

export async function continuePreloading(device: AudioConnection, pcm: ArrayBuffer, prepared: PreparedAudio, signal: AbortSignal,
  update: (status: AudioStatus) => void, keepLoading: () => boolean): Promise<PreparedAudio> {
  const offset = await transferUntil(device, pcm, prepared, prepared.preloadLimit, signal, update, keepLoading);
  return { ...prepared, offset };
}

export async function play(device: AudioConnection, pcm: ArrayBuffer, prepared: PreparedAudio, signal: AbortSignal,
  update: (status: AudioStatus) => void): Promise<void> {
  signal.throwIfAborted();
  const status = await device.control("play", prepared.session);
  signal.throwIfAborted();
  update(status);
  await transferUntil(device, pcm, prepared, pcm.byteLength - prepared.sourceOffset, signal, update);
  while (true) {
    signal.throwIfAborted();
    const current = await device.readAudio();
    signal.throwIfAborted();
    if (current.session !== prepared.session) throw new ProtocolError(messages.errors.sessionReplaced);
    update(current);
    if (current.state === "done") return;
    if (current.state === "failed") throw new ProtocolError(current.error || messages.errors.playbackFailed);
    await new Promise<void>(resolve => setTimeout(resolve, 250));
  }
}

export async function stopDevice(device: AudioConnection, signal?: AbortSignal): Promise<AudioStatus> {
  const status = await device.readAudio();
  signal?.throwIfAborted();
  if (["buffering", "armed", "playing", "paused"].includes(status.state)) {
    await device.control("stop", status.session);
  }
  return status;
}
