import { messages } from "./i18n";
import { decodeFile } from "./pcm";
import type { AudioChannels, PCMSource } from "./pcm";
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

export async function streamOpus(pcm: PCMSource, channels: AudioChannels, signal: AbortSignal, sourceOffset = 0) {
  const packetBytes = opusPacketBytes(channels);
  const changes = new EventTarget();
  const packets = new Map<number, Uint8Array<ArrayBuffer>>();
  const samples = (pcm.byteLength - sourceOffset) / (channels * 2);
  let count = 0;
  let available = 0;
  let consumed = 0;
  let requested = opusHeaderBytes;
  let priming: number | undefined;
  let failure: unknown;
  const notify = () => changes.dispatchEvent(new Event("encoded"));
  const byteLength = () => opusHeaderBytes + Math.ceil((samples + priming!) / samplesPerPacket) * packetBytes;

  async function changed(pending: AbortSignal): Promise<void> {
    pending.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const listener = new AbortController();
      changes.addEventListener("encoded", () => { listener.abort(); resolve(); }, { signal: listener.signal });
      pending.addEventListener("abort", () => { listener.abort(); reject(pending.reason); }, { signal: listener.signal });
    });
  }

  const encoder = new AudioEncoder({
    output(chunk, metadata) {
      const description = metadata?.decoderConfig?.description;
      if (description instanceof ArrayBuffer && description.byteLength >= 19 &&
          new TextDecoder().decode(new Uint8Array(description, 0, 8)) === "OpusHead") {
        priming = new DataView(description).getUint16(10, true);
      }
      if (chunk.byteLength !== packetBytes || chunk.duration !== 20000 || priming !== undefined && priming > maxPriming) {
        failure = new LocalizedError(messages.deviceDownload.compressionFailed);
      } else {
        const packet = new Uint8Array(packetBytes);
        chunk.copyTo(packet);
        packets.set(count++, packet);
        if (priming !== undefined) available = Math.min(byteLength(), opusHeaderBytes + count * packetBytes);
      }
      notify();
    },
    error(error) { failure = error; notify(); },
  });
  const abort = () => { if (encoder.state !== "closed") encoder.close(); };
  signal.addEventListener("abort", abort, { once: true });

  void (async () => {
    try {
      signal.throwIfAborted();
      encoder.configure(config(channels));
      encoder.addEventListener("dequeue", notify);
      for (let start = 0; start < samples;) {
        const requestedSamples = Math.ceil(Math.max(0, requested - opusHeaderBytes) / packetBytes) * samplesPerPacket;
        const frames = Math.min(samplesPerPacket * 10, samples - start,
          Math.max(samplesPerPacket * 10, requestedSamples + maxPriming + samplesPerPacket) - start);
        if (frames <= 0 || encoder.encodeQueueSize >= 8) {
          await changed(signal);
          if (failure) throw failure;
          continue;
        }
        const data = await pcm.read(sourceOffset + start * channels * 2, frames * channels * 2, signal);
        signal.throwIfAborted();
        const audio = new AudioData({ format: "s16", sampleRate: rate, numberOfChannels: channels,
          numberOfFrames: frames, timestamp: Math.round(start * 1000000 / rate), data });
        try { encoder.encode(audio); } finally { audio.close(); }
        start += frames;
        if (failure) throw failure;
      }
      await encoder.flush();
      if (priming === undefined || count < Math.ceil((samples + priming) / samplesPerPacket)) {
        throw new LocalizedError(messages.deviceDownload.compressionFailed);
      }
    } catch (error) {
      failure = error;
    } finally {
      signal.removeEventListener("abort", abort);
      abort();
      notify();
    }
  })();

  async function waitFor(length: number, pending: AbortSignal): Promise<void> {
    pending.throwIfAborted();
    while (available < length) {
      if (failure) throw failure;
      await changed(pending);
    }
    pending.throwIfAborted();
    if (failure) throw failure;
  }

  await waitFor(opusHeaderBytes, signal);
  return {
    compressed: true,
    byteLength: byteLength(),
    seconds: (count: number) =>
      Math.min(samples, Math.max(0, Math.floor((count - opusHeaderBytes) / packetBytes) * samplesPerPacket - priming!)) / rate,
    async read(offset: number, size: number, pending: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
      requested = Math.max(requested, offset + size);
      notify();
      await waitFor(offset + size, pending);
      const data = new Uint8Array(size);
      const header = new ArrayBuffer(opusHeaderBytes);
      new DataView(header).setUint32(0, priming!, true);
      new DataView(header).setUint32(4, samples, true);
      for (let copied = 0; copied < size;) {
        const position = offset + copied;
        const index = Math.floor((position - opusHeaderBytes) / packetBytes);
        const packet = position < opusHeaderBytes ? new Uint8Array(header) : packets.get(index)!;
        const from = position < opusHeaderBytes ? position : (position - opusHeaderBytes) % packetBytes;
        const count = Math.min(size - copied, packet.length - from);
        data.set(packet.subarray(from, from + count), copied);
        copied += count;
      }
      consumed = Math.max(consumed, offset + size);
      for (const index of packets.keys()) {
        if ((index + 1) * packetBytes + opusHeaderBytes > consumed) break;
        packets.delete(index);
      }
      notify();
      return data;
    },
  };
}
