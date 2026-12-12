import { afterAll, beforeAll, expect, test } from "bun:test";
import { decodeFile, openPCMFile } from "./pcm";
import { createTrackAudio } from "./track-stream";

class TestAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly data: Float32Array[];

  constructor(options: AudioBufferOptions) {
    this.numberOfChannels = options.numberOfChannels ?? 1;
    this.length = options.length;
    this.sampleRate = options.sampleRate;
    this.data = Array.from({ length: this.numberOfChannels }, () => new Float32Array(this.length));
  }
  getChannelData(index: number) { return this.data[index]!; }
  copyToChannel(source: Float32Array, index: number) { this.data[index]!.set(source); }
}

class TestOfflineAudioContext {
  readonly destination = {};
  buffer: TestAudioBuffer | undefined;
  constructor(readonly channels: number, readonly length: number, readonly rate: number) {}
  createBuffer(channels: number, length: number, sampleRate: number) {
    return new TestAudioBuffer({ numberOfChannels: channels, length, sampleRate });
  }
  createBufferSource() {
    const context = this;
    return {
      buffer: undefined as TestAudioBuffer | undefined,
      connect() {},
      start() { context.buffer = this.buffer; },
    };
  }
  async startRendering() {
    const source = this.buffer!;
    const output = this.createBuffer(this.channels, this.length, this.rate);
    for (let channel = 0; channel < this.channels; ++channel) {
      const input = source.getChannelData(channel);
      const target = output.getChannelData(channel);
      for (let i = 0; i < target.length; ++i) {
        const position = i * source.sampleRate / this.rate;
        const index = Math.floor(position);
        const first = input[index] ?? 0;
        target[i] = first + ((input[index + 1] ?? first) - first) * (position - index);
      }
    }
    return output;
  }
}

const originalAudioBuffer = Object.getOwnPropertyDescriptor(globalThis, "AudioBuffer");
const originalContext = Object.getOwnPropertyDescriptor(globalThis, "OfflineAudioContext");
beforeAll(() => {
  Object.defineProperty(globalThis, "AudioBuffer", { configurable: true, value: TestAudioBuffer });
  Object.defineProperty(globalThis, "OfflineAudioContext", { configurable: true, value: TestOfflineAudioContext });
});
afterAll(() => {
  if (originalAudioBuffer) Object.defineProperty(globalThis, "AudioBuffer", originalAudioBuffer);
  else Reflect.deleteProperty(globalThis, "AudioBuffer");
  if (originalContext) Object.defineProperty(globalThis, "OfflineAudioContext", originalContext);
  else Reflect.deleteProperty(globalThis, "OfflineAudioContext");
});

class LargeWav extends File {
  readonly pcmBytes = 3600 * 48000 * 4;
  readonly header = new Uint8Array(44);
  largestRead = 0;
  reads = 0;

  constructor() {
    super([], "one-hour.wav", { type: "audio/wav" });
    const view = new DataView(this.header.buffer);
    for (const [offset, text] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const) {
      this.header.set(new TextEncoder().encode(text), offset);
    }
    view.setUint32(4, this.pcmBytes + 36, true);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, 48000, true);
    view.setUint32(28, 192000, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 16, true);
    view.setUint32(40, this.pcmBytes, true);
  }
  override get size() { return this.pcmBytes + 44; }
  override async arrayBuffer(): Promise<ArrayBuffer> { throw new Error("The entire large file must not be read"); }
  override slice(start = 0, end = this.size): Blob {
    end = Math.min(end, this.size);
    this.largestRead = Math.max(this.largestRead, end - start);
    this.reads++;
    const data = new Uint8Array(end - start);
    for (let i = 0; i < data.length; ++i) {
      const position = start + i;
      if (position < 44) data[i] = this.header[position]!;
      else {
        const sample = Math.floor((position - 44) / 2) % 32768 - 16384;
        data[i] = (position - 44) % 2 ? sample >> 8 & 255 : sample & 255;
      }
    }
    return new Blob([data]);
  }
}

test("a large WAV is decoded in bounded reads and remains playable beyond one minute", async () => {
  const file = new LargeWav();
  const source = await openPCMFile(file, { sampleRate: 48000, channels: 2 });
  try {
    expect(source.byteLength).toBe(file.pcmBytes);
    const signal = new AbortController().signal;
    for (const offset of [0, 192000 - 6, 61 * 192000, file.pcmBytes - 8]) {
      const actual = await source.read(offset, 8, signal);
      const expected = new Uint8Array(await file.slice(44 + offset, 44 + offset + 8).arrayBuffer());
      expect(actual).toEqual(expected);
    }
    expect(file.largestRead).toBeLessThanOrEqual(1024 * 1024);
  } finally {
    source.close();
  }
});

test("offline decoding stops at its requested size without reading the whole large file", async () => {
  const file = new LargeWav();
  const pcm = await decodeFile(file, { sampleRate: 48000, channels: 2 }, 192000);
  expect(pcm.byteLength).toBe(192000);
  expect(new Uint8Array(pcm)).toEqual(new Uint8Array(await file.slice(44, 44 + 192000).arrayBuffer()));
  expect(file.largestRead).toBeLessThanOrEqual(1024 * 1024);
});

test("next-track preloading retains its opening audio and releases it when cancelled", async () => {
  const file = new LargeWav();
  const audio = createTrackAudio(file);
  try {
    const format = { sampleRate: 48000, channels: 2 } as const;
    await audio.preload(format);
    const source = await audio.get(format);
    const reads = file.reads;
    const signal = new AbortController().signal;
    const opening = await source.read(0, 3 * 192000, signal);
    expect(file.reads).toBe(reads);
    expect(opening.byteLength).toBe(3 * 192000);
    expect(file.largestRead).toBeLessThanOrEqual(1024 * 1024);
    audio.close();
    await expect(source.read(0, 4, signal)).rejects.toThrow();
  } finally {
    audio.close();
  }
});

test("the PCM cache releases chunks older than its one-minute window", async () => {
  const file = new LargeWav();
  const source = await openPCMFile(file, { sampleRate: 48000, channels: 2 });
  try {
    const signal = new AbortController().signal;
    for (let second = 0; second < 65; second++) await source.read(second * 192000, 4, signal);
    const reads = file.reads;
    await source.read(0, 4, signal);
    expect(file.reads).toBeGreaterThan(reads);
    const abort = new AbortController();
    abort.abort();
    await expect(source.read(0, 4, abort.signal)).rejects.toThrow();
  } finally {
    source.close();
  }
}, 15000);

test("resampled chunks preserve their positions and mix channels across second boundaries", async () => {
  const source = await openPCMFile(new LargeWav(), { sampleRate: 16000, channels: 1 });
  try {
    expect(source.byteLength).toBe(3600 * 32000);
    for (const offset of [0, 32000 - 4, 61 * 32000]) {
      const data = await source.read(offset, 8, new AbortController().signal);
      const expected = Int16Array.from({ length: 4 }, (_, i) => {
        const sample = (offset / 2 + i) * 3 * 2;
        return Math.round(((sample % 32768 - 16384) + ((sample + 1) % 32768 - 16384)) / 2);
      });
      expect(new Int16Array(data.buffer)).toEqual(expected);
    }
  } finally {
    source.close();
  }
});

test("progressively decoded waveforms distinguish matching peaks with different energy", async () => {
  const samples = new Int16Array(4096);
  for (let i = 0; i < samples.length / 2; i += 8) samples[i] = -32768;
  samples.fill(-32768, samples.length / 2);
  const header = new LargeWav().header;
  const view = new DataView(header.buffer);
  view.setUint32(4, samples.byteLength + 36, true);
  view.setUint32(40, samples.byteLength, true);
  const source = await openPCMFile(new File([header, samples], "waveform.wav"), { sampleRate: 48000, channels: 2 });
  try {
    await source.read(0, source.byteLength, new AbortController().signal);
    expect(source.waveform[0]).toBeGreaterThan(0);
    expect(source.waveform[0]).toBeLessThan(128);
    expect(source.waveform.at(-1)).toBe(255);
  } finally {
    source.close();
  }
});
