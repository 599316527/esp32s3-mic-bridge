import { expect, test } from "bun:test";
import type { AudioConnection, AudioStatus } from "./api";
import { prepare } from "./upload";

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
