import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from "mediabunny";
import { messages } from "./i18n";
import { LocalizedError } from "./ui-error";

export const SAMPLE_RATE = 16000;
export type AudioChannels = 1 | 2;
export type AudioFormat = { readonly sampleRate: number; readonly channels: AudioChannels };
export type ExpectedAudioFormat = { readonly sampleRate: number; readonly channels?: AudioChannels };
const WAVEFORM_WINDOW_COUNT = 512;
export const MAX_PRELOAD_SECONDS = 60;

export type PCMSource = {
  readonly compressed: false;
  readonly byteLength: number;
  readonly waveform: Uint8Array;
  read(offset: number, size: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  close(): void;
};

export class AudioFileError extends LocalizedError {
  constructor(readonly reason: "empty" | "too-long" | "channels", message: string) {
    super(message);
    this.name = "AudioFileError";
  }
}

export function encodePCM16(channels: readonly Float32Array[], outputChannels: AudioChannels = 1): ArrayBuffer {
  const first = channels[0];
  if (first === undefined || first.length === 0) {
    throw new AudioFileError("empty", messages.errors.audioEmpty);
  }
  if (first.length * outputChannels * 2 > 0x7fffffff) {
    throw new AudioFileError("too-long", messages.errors.audioTooLong);
  }
  if (channels.some(channel => channel.length !== first.length)) {
    throw new AudioFileError("channels", messages.errors.channelLengths);
  }
  const output = new ArrayBuffer(first.length * outputChannels * 2);
  const samples = new DataView(output);
  const source = outputChannels === 1 ? [channels] : [[first], [channels[1] ?? first]];
  let offset = 0;
  for (let i = 0; i < first.length; ++i) {
    for (const mix of source) {
      let sum = 0;
      for (const channel of mix) {
        const sample = channel[i];
        if (sample === undefined || !Number.isFinite(sample)) {
          throw new AudioFileError("channels", messages.errors.invalidSample);
        }
        sum += sample;
      }
      const value = Math.max(-32768, Math.min(32767, Math.round(sum / mix.length * 32768)));
      samples.setInt16(offset, value, true);
      offset += 2;
    }
  }
  return output;
}

export async function openPCMFile(file: File, format: AudioFormat, signal?: AbortSignal): Promise<PCMSource> {
  const input = new Input({ source: new BlobSource(file, { maxCacheSize: 1024 * 1024, useStreamReader: false }), formats: ALL_FORMATS });
  const chunks = new Map<number, Promise<ArrayBuffer>>();
  const close = (): void => {
    signal?.removeEventListener("abort", close);
    chunks.clear();
    input.dispose();
  };
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) throw new LocalizedError(messages.errors.audioDecodeFailed);
    const duration = await track.computeDuration();
    const frames = Math.round(duration * format.sampleRate);
    const byteLength = frames * format.channels * 2;
    if (!frames) throw new AudioFileError("empty", messages.errors.audioEmpty);
    if (byteLength > 0x7fffffff) throw new AudioFileError("too-long", messages.errors.audioTooLong);
    const sourceChannels = await track.getNumberOfChannels();
    const sourceRate = await track.getSampleRate();
    let divisor = sourceRate;
    let remainder = format.sampleRate;
    while (remainder) [divisor, remainder] = [remainder, divisor % remainder];
    const overlap = Math.ceil(0.02 * divisor) / divisor;
    const bytesPerSecond = format.sampleRate * format.channels * 2;
    const waveform = new Uint8Array(Math.min(WAVEFORM_WINDOW_COUNT, byteLength / 2));
    const squares = new Float64Array(waveform.length);
    const counts = new Uint32Array(waveform.length);
    const measured = new Set<number>();

    async function readChannels(start: number, end: number): Promise<Float32Array[]> {
      const length = Math.round((end - start) * sourceRate);
      const channels = Array.from({ length: sourceChannels }, () => new Float32Array(length));
      const sink = new AudioBufferSink(track!);
      for await (const { buffer, timestamp } of sink.buffers(start, end)) {
        signal?.throwIfAborted();
        const position = Math.round((timestamp - start) * sourceRate);
        const from = Math.max(0, -position);
        const count = Math.min(buffer.length - from, length - Math.max(0, position));
        if (count > 0) channels.forEach((channel, i) => {
          channel.set(buffer.getChannelData(i).subarray(from, from + count), Math.max(0, position));
        });
      }
      return channels;
    }

    async function decodeChunk(index: number): Promise<ArrayBuffer> {
      signal?.throwIfAborted();
      const start = index;
      const end = Math.min(duration, index + 1);
      const chunkFrames = Math.min(format.sampleRate, frames - index * format.sampleRate);
      let channels: Float32Array[];
      if (sourceRate === format.sampleRate) {
        channels = await readChannels(start, end);
      } else {
        const renderStart = Math.max(0, start - overlap);
        const renderEnd = Math.min(duration, end + overlap);
        const context = new OfflineAudioContext(sourceChannels, Math.ceil((renderEnd - renderStart) * format.sampleRate), format.sampleRate);
        const data = await readChannels(renderStart, renderEnd);
        const buffer = context.createBuffer(sourceChannels, data[0]!.length, sourceRate);
        data.forEach((channel, i) => buffer.copyToChannel(channel, i));
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.start();
        const rendered = await context.startRendering();
        const from = Math.round((start - renderStart) * format.sampleRate);
        channels = Array.from({ length: sourceChannels }, (_, i) => rendered.getChannelData(i).subarray(from, from + chunkFrames));
      }
      signal?.throwIfAborted();
      const pcm = encodePCM16(channels, format.channels);
      if (!measured.has(index)) {
        measured.add(index);
        const samples = new Int16Array(pcm);
        const base = index * bytesPerSecond / 2;
        for (let i = 0; i < samples.length; ++i) {
          const bar = Math.min(waveform.length - 1, Math.floor((base + i) * waveform.length / (byteLength / 2)));
          squares[bar]! += samples[i]! ** 2;
          counts[bar]!++;
        }
        const levels = squares.map((value, i) => counts[i] ? value / counts[i]! : 0);
        const maximum = Math.max(...levels);
        levels.forEach((value, i) => { waveform[i] = maximum ? Math.round(Math.sqrt(value / maximum) * 255) : 0; });
      }
      return pcm;
    }

    return {
      compressed: false, byteLength, waveform, close,
      async read(offset, size, pending) {
        pending.throwIfAborted();
        signal?.throwIfAborted();
        const output = new Uint8Array(size);
        for (let copied = 0; copied < size;) {
          const position = offset + copied;
          const index = Math.floor(position / bytesPerSecond);
          let chunk = chunks.get(index);
          if (!chunk) {
            if (chunks.size === MAX_PRELOAD_SECONDS) chunks.delete(chunks.keys().next().value!);
            chunk = decodeChunk(index);
            chunks.set(index, chunk);
          }
          const data = new Uint8Array(await chunk);
          pending.throwIfAborted();
          const from = position % bytesPerSecond;
          const count = Math.min(size - copied, data.length - from);
          output.set(data.subarray(from, from + count), copied);
          copied += count;
        }
        return output;
      },
    };
  } catch (error) {
    close();
    signal?.throwIfAborted();
    if (error instanceof LocalizedError) throw error;
    throw new LocalizedError(messages.errors.audioDecodeFailed, { cause: error });
  }
}

export async function decodeFile(file: File, format: AudioFormat, maxBytes = Infinity): Promise<ArrayBuffer> {
  const source = await openPCMFile(file, format);
  try {
    const size = Math.min(source.byteLength, maxBytes);
    return (await source.read(0, size - size % (format.channels * 2), new AbortController().signal)).buffer;
  } finally {
    source.close();
  }
}

export async function readAudioDuration(file: File): Promise<number | undefined> {
  const media = document.createElement("audio");
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<number | undefined>(resolve => {
      media.addEventListener("loadedmetadata", () => resolve(Number.isFinite(media.duration) ? media.duration : undefined),
        { once: true });
      media.addEventListener("error", () => resolve(undefined), { once: true });
      media.preload = "metadata";
      media.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
    media.removeAttribute("src");
    media.load();
  }
}
