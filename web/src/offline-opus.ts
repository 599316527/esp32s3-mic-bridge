import { messages } from "./i18n";
import { decodeFile } from "./pcm";
import type { AudioChannels } from "./pcm";
import { LocalizedError } from "./ui-error";

const rate = 48000;
const samplesPerPacket = 960;
const maxPriming = samplesPerPacket - 1;
export const streamOpusFirmwareVersion = "0.3.1";
export const opusHeaderBytes = 8;
export const opusPacketBytes = (channels: AudioChannels) => 80 * channels;
export const supportsStreamOpus = (version: string | undefined) =>
  !!version && version.localeCompare(streamOpusFirmwareVersion, "en", { numeric: true }) >= 0;

function config(channels: AudioChannels): AudioEncoderConfig {
  return { codec: "opus", sampleRate: rate, numberOfChannels: channels, bitrate: 32000 * channels, bitrateMode: "constant" };
}

export async function supportsOfflineOpus(channels: AudioChannels): Promise<boolean> {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") return false;
  try {
    return !!(await AudioEncoder.isConfigSupported(config(channels))).supported;
  } catch {
    return false;
  }
}

export function opusBytes(seconds: number, channels: AudioChannels): number {
  return opusHeaderBytes + Math.ceil((Math.round(seconds * rate) + maxPriming) / samplesPerPacket) * opusPacketBytes(channels);
}

export function opusSeconds(bytes: number, channels: AudioChannels): number {
  const packets = Math.floor((bytes - opusHeaderBytes) / opusPacketBytes(channels));
  return Math.max(0, (packets * samplesPerPacket - maxPriming) / rate);
}

export async function encodeOfflineOpus(file: File, channels: AudioChannels, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const packetBytes = opusPacketBytes(channels);
  const maxPackets = Math.floor((limit - opusHeaderBytes) / packetBytes);
  const maxSamples = maxPackets * samplesPerPacket;
  const pcm = new Int16Array(await decodeFile(file, { sampleRate: rate, channels }, maxSamples * 2 * channels));
  return encodeOpus(pcm, channels, maxPackets);
}

async function encodeOpus(pcm: Int16Array, channels: AudioChannels, maxPackets: number,
  progress?: (data: Uint8Array<ArrayBuffer>, available: number, priming: number) => void,
  signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const packetBytes = opusPacketBytes(channels);
  const maxSamples = maxPackets * samplesPerPacket;
  const samples = pcm.length / channels;
  const data = new Uint8Array(opusHeaderBytes + Math.min(maxPackets, Math.ceil((samples + maxPriming) / samplesPerPacket)) * packetBytes);
  const header = new DataView(data.buffer);
  let packets = 0;
  let priming: number | undefined;
  let failure: Error | undefined;
  let resume: (() => void) | undefined;
  const encoder = new AudioEncoder({
    output(chunk, metadata) {
      const description = metadata?.decoderConfig?.description;
      if (description instanceof ArrayBuffer && description.byteLength >= 19) {
        const id = new Uint8Array(description, 0, 8);
        if (new TextDecoder().decode(id) === "OpusHead") priming = new DataView(description).getUint16(10, true);
      }
      if (chunk.byteLength !== packetBytes || chunk.duration !== 20000) {
        failure = new LocalizedError(messages.deviceDownload.compressionFailed);
        return;
      }
      const offset = opusHeaderBytes + packets * packetBytes;
      if (offset < data.length) chunk.copyTo(data.subarray(offset, offset + packetBytes));
      packets++;
      if (priming !== undefined && priming <= maxPriming) {
        const stored = Math.min(samples, maxSamples - priming);
        const count = Math.ceil((priming + stored) / samplesPerPacket);
        header.setUint32(0, priming, true);
        header.setUint32(4, stored, true);
        if (progress) {
          const bytes = data.subarray(0, opusHeaderBytes + count * packetBytes);
          progress(bytes, Math.min(bytes.length, opusHeaderBytes + packets * packetBytes), priming);
        }
      }
    },
    error(error) { failure = error; resume?.(); },
  });
  const abort = () => { if (encoder.state !== "closed") encoder.close(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    encoder.configure(config(channels));
    const batchSize = samplesPerPacket * 10;
    for (let start = 0; start < samples; start += batchSize) {
      const frames = Math.min(batchSize, samples - start);
      const audio = new AudioData({
        format: "s16", sampleRate: rate, numberOfChannels: channels, numberOfFrames: frames,
        timestamp: Math.round(start * 1000000 / rate),
        data: pcm.subarray(start * channels, (start + frames) * channels),
      });
      try { encoder.encode(audio); } finally { audio.close(); }
      if (encoder.encodeQueueSize >= 8) {
        await new Promise<void>(resolve => {
          const listener = new AbortController();
          resume = () => { listener.abort(); resolve(); };
          encoder.addEventListener("dequeue", resume, { signal: listener.signal });
          signal?.addEventListener("abort", resume, { signal: listener.signal });
        });
        resume = undefined;
      }
      signal?.throwIfAborted();
      if (failure) throw failure;
    }
    await encoder.flush();
    if (failure) throw failure;
  } catch (error) {
    signal?.throwIfAborted();
    throw new LocalizedError(messages.deviceDownload.compressionFailed, { cause: error });
  } finally {
    signal?.removeEventListener("abort", abort);
    if (encoder.state !== "closed") encoder.close();
  }
  if (priming === undefined || priming > maxPriming) throw new LocalizedError(messages.deviceDownload.compressionFailed);
  const storedSamples = Math.min(samples, maxSamples - priming);
  const count = Math.ceil((priming + storedSamples) / samplesPerPacket);
  if (count > packets || count > maxPackets) throw new LocalizedError(messages.deviceDownload.compressionFailed);
  header.setUint32(0, priming, true);
  header.setUint32(4, storedSamples, true);
  return data.subarray(0, opusHeaderBytes + count * packetBytes);
}

export async function streamOpus(pcm: Int16Array, channels: AudioChannels, signal: AbortSignal) {
  const packetBytes = opusPacketBytes(channels);
  const changes = new EventTarget();
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  let available = 0;
  let priming = 0;
  let failure: unknown;
  void encodeOpus(pcm, channels, Infinity, (data, received, skip) => {
    bytes = data;
    available = received;
    priming = skip;
    changes.dispatchEvent(new Event("encoded"));
  }, signal).catch(error => {
    failure = error;
    changes.dispatchEvent(new Event("encoded"));
  });

  async function waitFor(length: number, pending: AbortSignal): Promise<void> {
    pending.throwIfAborted();
    while (available < length) {
      if (failure) throw failure;
      await new Promise<void>((resolve, reject) => {
        const listener = new AbortController();
        changes.addEventListener("encoded", () => { listener.abort(); resolve(); }, { signal: listener.signal });
        pending.addEventListener("abort", () => { listener.abort(); reject(pending.reason); }, { signal: listener.signal });
      });
    }
    pending.throwIfAborted();
    if (failure) throw failure;
  }

  await waitFor(opusHeaderBytes, signal);
  if (!bytes) throw new LocalizedError(messages.deviceDownload.compressionFailed);
  const data = bytes;
  const samples = pcm.length / channels;
  return {
    byteLength: data.byteLength,
    seconds: (count: number) =>
      Math.min(samples, Math.max(0, Math.floor((count - opusHeaderBytes) / packetBytes) * samplesPerPacket - priming)) / rate,
    async read(offset: number, size: number, pending: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
      await waitFor(offset + size, pending);
      return data.subarray(offset, offset + size);
    },
  };
}
