import { afterAll, beforeAll, expect, test } from "bun:test";
import { streamOpus } from "./offline-opus";
import type { PCMSource } from "./pcm";
import type { AudioConnection, AudioStatus } from "./api";
import { createTrackStream } from "./track-stream";
import type { TrackState } from "./track-stream";

class TestAudioData {
  readonly numberOfFrames: number;
  constructor(options: AudioDataInit) { this.numberOfFrames = options.numberOfFrames; }
  close() {}
}

class TestAudioEncoder extends EventTarget {
  state = "unconfigured";
  encodeQueueSize = 0;
  frames = 0;
  packets = 0;
  constructor(readonly callbacks: AudioEncoderInit) { super(); }
  configure() { this.state = "configured"; }
  emit(count: number) {
    while (this.packets < count) {
      const index = this.packets++;
      const description = new ArrayBuffer(19);
      new Uint8Array(description).set(new TextEncoder().encode("OpusHead"));
      new DataView(description).setUint16(10, 312, true);
      this.callbacks.output({
        byteLength: 160, duration: 20000,
        copyTo(target: AllowSharedBufferSource) {
          const bytes = ArrayBuffer.isView(target)
            ? new Uint8Array(target.buffer, target.byteOffset, target.byteLength) : new Uint8Array(target);
          bytes.fill(index % 251);
        },
      } as EncodedAudioChunk, index === 0 ? { decoderConfig: {
        codec: "opus", sampleRate: 48000, numberOfChannels: 2, description,
      } } : {});
    }
  }
  encode(data: TestAudioData) {
    this.frames += data.numberOfFrames;
    this.encodeQueueSize++;
    queueMicrotask(() => {
      if (this.state === "closed") return;
      this.emit(Math.floor((this.frames + 312) / 960));
      this.encodeQueueSize--;
      this.dispatchEvent(new Event("dequeue"));
    });
  }
  async flush() { this.emit(Math.ceil((this.frames + 312) / 960)); }
  close() { this.state = "closed"; }
}

const originalEncoder = Object.getOwnPropertyDescriptor(globalThis, "AudioEncoder");
const originalData = Object.getOwnPropertyDescriptor(globalThis, "AudioData");
beforeAll(() => {
  Object.defineProperty(globalThis, "AudioEncoder", { configurable: true, value: TestAudioEncoder });
  Object.defineProperty(globalThis, "AudioData", { configurable: true, value: TestAudioData });
});
afterAll(() => {
  if (originalEncoder) Object.defineProperty(globalThis, "AudioEncoder", originalEncoder);
  else Reflect.deleteProperty(globalThis, "AudioEncoder");
  if (originalData) Object.defineProperty(globalThis, "AudioData", originalData);
  else Reflect.deleteProperty(globalThis, "AudioData");
});

test("Opus reads a long PCM source on demand and keeps packet boundaries across sixty seconds", async () => {
  let readEnd = 0;
  const pcm: PCMSource = {
    compressed: false, byteLength: 2 * 3600 * 192000, waveform: new Uint8Array(512), close() {},
    async read(offset, size, signal) {
      signal.throwIfAborted();
      readEnd = Math.max(readEnd, offset + size);
      return new Uint8Array(size);
    },
  };
  const abort = new AbortController();
  try {
    const opus = await streamOpus(pcm, 2, abort.signal);
    expect(readEnd).toBeLessThan(192000);
    const header = await opus.read(0, 8, abort.signal);
    expect(new DataView(header.buffer).getUint32(0, true)).toBe(312);
    expect(new DataView(header.buffer).getUint32(4, true)).toBe(2 * 3600 * 48000);
    let offset = 8;
    while (offset < 61 * 8000 + 8) {
      const size = Math.min(486, 61 * 8000 + 8 - offset);
      const data = await opus.read(offset, size, abort.signal);
      expect(data).toEqual(Uint8Array.from({ length: size }, (_, i) => Math.floor((offset + i - 8) / 160) % 251));
      offset += size;
    }
    expect(readEnd).toBeLessThan(62 * 192000);
    expect(opus.seconds(offset)).toBeGreaterThan(60);
  } finally {
    abort.abort();
  }
});

test("Opus flushes the final partial packet and applies a reconnect's PCM offset", async () => {
  const reads: number[] = [];
  const pcm: PCMSource = {
    compressed: false, byteLength: 3 * 192000, waveform: new Uint8Array(512), close() {},
    async read(offset, size) { reads.push(offset); return new Uint8Array(size); },
  };
  const abort = new AbortController();
  try {
    const opus = await streamOpus(pcm, 2, abort.signal, 2 * 192000);
    let offset = 0;
    while (offset < opus.byteLength) {
      const size = Math.min(486, opus.byteLength - offset);
      await opus.read(offset, size, abort.signal);
      offset += size;
    }
    expect(reads[0]).toBe(2 * 192000);
    expect(opus.byteLength).toBe(8 + 51 * 160);
    expect(opus.seconds(opus.byteLength)).toBe(1);
  } finally {
    abort.abort();
  }
});

test.each([
  { name: "USB PCM", compress: false, mtu: 0 },
  { name: "Bluetooth PCM", compress: false, mtu: 517 },
  { name: "USB OPUS", compress: true, mtu: 0 },
  { name: "Bluetooth OPUS", compress: true, mtu: 517 },
].flatMap(mode => ["playing", "ready", "paused"].map(phase => ({ ...mode, phase }))))(
  "$name seeks forward and backward while preserving $phase", async ({ compress, mtu, phase }) => {
    const reads: number[] = [];
    const pcm: PCMSource = {
      compressed: false, byteLength: 100 * 192000, waveform: new Uint8Array(512), close() {},
      async read(offset, size, signal) {
        signal.throwIfAborted();
        reads.push(offset);
        return new Uint8Array(size);
      },
    };
    let current: AudioStatus = {
      session: 0, state: "idle", error: "", total: 0, received: 0, played: 0, buffered: 0,
      capacity: 4194304, prefill: compress ? 168 : 192000, underruns: 0, usb_active: false,
      mtu, sampleRate: 48000, result: 0, link_ready: true,
    };
    const link: AudioConnection = {
      sampleRate: 48000, channels: 2, supportsSampleRate: true, supportsChannels: true,
      firmwareVersion: "0.3.1", deviceName: undefined, rename: undefined, restart: undefined,
      readAudio: async () => current,
      async control(command, value) {
        if (command === "begin" || command === "beginOpus") {
          expect(command).toBe(compress ? "beginOpus" : "begin");
          current = { ...current, session: current.session + 1, state: "buffering", total: value!, received: 0, played: 0, buffered: 0 };
        } else if (command === "play") current = { ...current, state: "playing" };
        else if (command === "pause") current = { ...current, state: "paused" };
        else if (command === "resume") current = { ...current, state: "playing" };
        else if (command === "stop") current = { ...current, state: "idle" };
        return current;
      },
      async sendPacket(packet) {
        const header = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
        expect(header.getUint32(0, true)).toBe(current.session);
        expect(header.getUint32(4, true)).toBe(current.received);
        current = { ...current, received: current.received + packet.byteLength - 8,
          buffered: current.buffered + packet.byteLength - 8 };
      },
      close: async () => {},
    };
    let state: TrackState | undefined;
    let changed = Promise.withResolvers<void>();
    const failures: string[] = [];
    let closed = false;
    const run = createTrackStream({ file: new File([], "seek.wav"), get: async () => pcm, preload: async () => {},
      close: () => { closed = true; } }, phase !== "ready", compress, {
      update(snapshot) { state = snapshot; changed.resolve(); changed = Promise.withResolvers<void>(); },
      ended() { throw new Error("Unexpected end during seek"); },
      failed() { throw new Error("Unexpected failure during seek"); },
      participantFailed(_id, message) { failures.push(message); },
    });
    const waitFor = async (predicate: () => boolean) => {
      while (!predicate()) await changed.promise;
    };
    try {
      run.sync(new Map([["device", link]]));
      await waitFor(() => state?.phase === (phase === "ready" ? "ready" : "playing"));
      if (phase === "paused") await run.pausePlayback(true);
      const expected = phase === "ready" ? "ready" : phase === "paused" ? "paused" : "playing";
      for (const target of [70, 10]) {
        const previousSession = current.session;
        const previousTotal = current.total;
        reads.length = 0;
        run.seek(target);
        await waitFor(() => current.session > previousSession && current.received > 0 &&
          state?.phase === expected && state.progress?.played === target && reads.length > 0);
        expect(reads[0]).toBe(target * 192000);
        expect(state!.progress!.total).toBe(100);
        expect(current.total).not.toBe(previousTotal);
        expect(run.started()).toBe(phase !== "ready");
        expect(closed).toBe(false);
      }
      if (phase === "paused") {
        await run.pausePlayback(false);
        await waitFor(() => state?.phase === "playing");
        expect(state!.progress!.played).toBe(10);
      }
      run.seek(60);
      run.seek(20);
      await waitFor(() => state?.phase === (phase === "ready" ? "ready" : "playing") &&
        state.progress?.played === 20 && current.received > 0);
      expect(failures).toEqual([]);
    } finally {
      run.close();
    }
  });
