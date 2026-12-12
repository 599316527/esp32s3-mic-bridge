import { audioStatusBytes, ProtocolError } from "./api";
import type { AudioConnection, AudioStatus } from "./api";
import { messages } from "./i18n";
import { opusHeaderBytes, opusPacketBytes } from "./offline-opus";
import { MAX_PRELOAD_SECONDS } from "./pcm";
import { usbPayloadBytes } from "./usb";

const blePayloadBytes = 486;

export type UploadAudio = ArrayBuffer | {
  readonly compressed: boolean;
  readonly byteLength: number;
  read(offset: number, size: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
};

export type PreparedAudio = {
  readonly session: number;
  readonly offset: number;
  readonly payload: number;
  readonly preloadLimit: number;
  readonly sourceOffset: number;
};

function aheadBytes(device: AudioConnection, audio: UploadAudio): number {
  return !(audio instanceof ArrayBuffer) && audio.compressed
    ? MAX_PRELOAD_SECONDS * 50 * opusPacketBytes(device.channels)
    : MAX_PRELOAD_SECONDS * device.sampleRate * device.channels * 2;
}

async function transferUntil(device: AudioConnection, data: UploadAudio, prepared: PreparedAudio, limit: number,
  signal: AbortSignal, update: (status: AudioStatus) => void, keepLoading = () => true): Promise<number> {
  let offset = prepared.offset;
  if (offset >= limit || !keepLoading()) return offset;
  const audio = data instanceof ArrayBuffer ? new Uint8Array(data, prepared.sourceOffset) : data;
  let status = await device.readAudio();
  const bluetooth = status.mtu !== 0;
  const waitForAck = status.mtu >= audioStatusBytes + 3 ? device.waitForAudioAck : undefined;
  const window = prepared.payload * (waitForAck ? 40 : 24);
  const ahead = aheadBytes(device, data);
  const header = !(data instanceof ArrayBuffer) && data.compressed ? opusHeaderBytes : 0;
  let ackDeadline = performance.now() + 5000;
  while (true) {
    signal.throwIfAborted();
    if (status.session !== prepared.session || status.state === "idle") {
      throw new ProtocolError(status.error || messages.errors.sessionStopped);
    }
    const acknowledged = status.received;
    if (status.result !== 0 || status.state === "failed" || acknowledged > offset) {
      throw new ProtocolError(status.error || messages.errors.packetRejected);
    }
    const sending = offset < limit && keepLoading();
    if (!sending && acknowledged === offset) return offset;
    const end = sending && (bluetooth || acknowledged === offset)
      ? Math.min(limit, status.played + ahead + (status.played === 0 ? header : 0),
        acknowledged + status.capacity - status.buffered, acknowledged + window)
      : offset;
    if (acknowledged === offset) {
      if (end <= offset) await new Promise<void>(resolve => setTimeout(resolve, 50));
      ackDeadline = performance.now() + 5000;
    } else if (performance.now() > ackDeadline) {
      throw new ProtocolError(messages.errors.receiveTimeout);
    }
    while (offset < end && keepLoading()) {
      signal.throwIfAborted();
      const size = Math.min(prepared.payload, end - offset);
      const packet = new Uint8Array(size + 8);
      const header = new DataView(packet.buffer);
      header.setUint32(0, prepared.session, true);
      header.setUint32(4, offset, true);
      const chunk = audio instanceof Uint8Array
        ? audio.subarray(offset, offset + size)
        : await audio.read(offset + prepared.sourceOffset, size, signal);
      signal.throwIfAborted();
      packet.set(chunk, 8);
      await device.sendPacket(packet);
      offset += size;
    }
    signal.throwIfAborted();
    status = offset > acknowledged && waitForAck
      ? await waitForAck(prepared.session, acknowledged, signal)
      : await device.readAudio();
    if (status.received > acknowledged) ackDeadline = performance.now() + 5000;
    if (status.received === acknowledged && offset > acknowledged) {
      await new Promise<void>(resolve => setTimeout(resolve, bluetooth ? 5 : 10));
    }
    update(status);
  }
}

export async function prepare(device: AudioConnection, pcm: UploadAudio, prefillSeconds: number, signal: AbortSignal,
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
  const compressed = !(pcm instanceof ArrayBuffer) && pcm.compressed;
  status = await device.control(compressed ? "beginOpus" : "begin", total);
  const preloadBytes = aheadBytes(device, pcm) + (compressed ? opusHeaderBytes : 0);
  const prepared = {
    session: status.session,
    offset: 0,
    payload: status.mtu === 0 ? usbPayloadBytes : Math.min(blePayloadBytes, (status.mtu - 11) & ~1),
    preloadLimit: Math.min(total, status.capacity, preloadBytes),
    sourceOffset,
  };
  signal.throwIfAborted();
  update(status);
  const offset = await transferUntil(device, pcm, prepared, Math.min(total, status.prefill), signal, update);
  return { ...prepared, offset };
}

export async function continuePreloading(device: AudioConnection, pcm: UploadAudio, prepared: PreparedAudio, signal: AbortSignal,
  update: (status: AudioStatus) => void, keepLoading: () => boolean): Promise<PreparedAudio> {
  const offset = await transferUntil(device, pcm, prepared, prepared.preloadLimit, signal, update, keepLoading);
  return { ...prepared, offset };
}

export async function play(device: AudioConnection, pcm: UploadAudio, prepared: PreparedAudio, signal: AbortSignal,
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
