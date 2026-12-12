import { expect, test } from "bun:test";
import type { AudioConnection, AudioStatus } from "./api";
import { continuePreloading, play, prepare } from "./upload";

test("Bluetooth rolls the send window forward on a partial acknowledgement", async () => {
  const payload = 486;
  const pcm = Uint8Array.from({ length: payload * 60 + 2 }, (_, index) => index % 251);
  const output = new Uint8Array(pcm.length);
  let sent = 0;
  let acknowledged = 0;
  let started = false;
  let reads = 0;
  const status = (): AudioStatus => ({
    session: 1, state: started ? "buffering" : "idle", error: "", result: 0, usb_active: false,
    total: pcm.length, received: acknowledged, played: 0, buffered: acknowledged,
    capacity: pcm.length, prefill: pcm.length, underruns: 0, mtu: 517, sampleRate: 48000, link_ready: true,
  });
  const connection: AudioConnection = {
    sampleRate: 48000, channels: 1, supportsSampleRate: true, supportsChannels: false, firmwareVersion: "0.2.9",
    deviceName: undefined, rename: undefined, restart: undefined,
    close: async () => {},
    readAudio: async () => {
      reads++;
      return status();
    },
    control: async command => {
      if (command === "begin") started = true;
      return status();
    },
    sendPacket: async packet => {
      const header = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
      expect(header.getUint32(4, true)).toBe(sent);
      expect(packet.byteLength).toBeLessThanOrEqual(payload + 8);
      output.set(packet.subarray(8), sent);
      sent += packet.byteLength - 8;
      expect(sent - acknowledged).toBeLessThanOrEqual(payload * 40);
    },
    waitForAudioAck: async (_session, received) => {
      expect(received).toBe(acknowledged);
      expect(sent).toBe(acknowledged === 0 ? payload * 40 : pcm.length);
      acknowledged = Math.min(sent, acknowledged + payload * 24);
      return status();
    },
  };
  const prepared = await prepare(connection, pcm.buffer, 2, new AbortController().signal, () => {});
  expect(prepared.offset).toBe(pcm.length);
  expect(reads).toBe(2);
  expect(output).toEqual(pcm);
});

test.each([
  { mode: "USB PCM", compressed: false, mtu: 0 },
  { mode: "Bluetooth PCM", compressed: false, mtu: 517 },
  { mode: "USB Opus", compressed: true, mtu: 0 },
  { mode: "Bluetooth Opus", compressed: true, mtu: 517 },
])("$mode limits loading to sixty seconds ahead, including pauses", async ({ compressed, mtu }) => {
  const channels = compressed ? 2 : 1;
  const sampleRate = compressed ? 48000 : 16000;
  const bytesPerSecond = compressed ? 8000 : 32000;
  const header = compressed ? 8 : 0;
  const total = 120 * bytesPerSecond + header;
  let received = 0;
  let played = 0;
  let started = false;
  let playing = false;
  let pausedReads = 0;
  const positions: number[] = [];
  const status = (): AudioStatus => ({
    session: 1, state: !started ? "idle" : playing ? played === total ? "done" : pausedReads < 2 ? "paused" : "playing" : "buffering",
    error: "", result: 0, usb_active: false, total, received, played, buffered: received - played,
    capacity: total + 4096, prefill: bytesPerSecond + header, underruns: 0, mtu, sampleRate, link_ready: true,
  });
  const connection: AudioConnection = {
    sampleRate, channels, supportsSampleRate: true, supportsChannels: true, firmwareVersion: "0.3.1",
    deviceName: undefined, rename: undefined, restart: undefined, close: async () => {},
    readAudio: async () => {
      if (playing) {
        if (pausedReads < 2) {
          expect(received).toBe(60 * bytesPerSecond + header);
          pausedReads++;
        } else if (received === total) played = total;
        else if (received >= played + 60 * bytesPerSecond + (played === 0 ? header : 0)) {
          played += bytesPerSecond + (played === 0 ? header : 0);
        }
      }
      return status();
    },
    control: async command => {
      if (command === "begin" || command === "beginOpus") {
        expect(command).toBe(compressed ? "beginOpus" : "begin");
        started = true;
      }
      if (command === "play") playing = true;
      return status();
    },
    sendPacket: async packet => { received += packet.byteLength - 8; },
  };
  const source = {
    compressed, byteLength: total,
    async read(offset: number, size: number) {
      expect(offset + size).toBeLessThanOrEqual(played + 60 * bytesPerSecond + (played === 0 ? header : 0));
      positions.push(played);
      return new Uint8Array(size);
    },
  };
  const signal = new AbortController().signal;
  const initial = await prepare(connection, source, 1, signal, () => {});
  const preloaded = await continuePreloading(connection, source, initial, signal, () => {}, () => true);
  expect(preloaded.offset).toBe(60 * bytesPerSecond + header);
  await play(connection, source, preloaded, signal, () => {});
  expect(received).toBe(total);
  expect(positions).toContain(bytesPerSecond + header);
  expect(positions).toContain(2 * bytesPerSecond + header);
  expect(pausedReads).toBe(2);
});
