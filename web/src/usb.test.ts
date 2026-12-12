import { expect, spyOn, test } from "bun:test";
import { chooseDevice, connect, ProtocolError } from "./api";
import { messages } from "./i18n";
import { prepare } from "./upload";

test.each([
  { board: "ESP32-S3 legacy", vendorId: 0x303a, productId: 0x4001, rate: 48000, capacity: 4194304, configurable: false },
  { board: "RP2040 legacy", vendorId: 0xcafe, productId: 0x4030, rate: 16000, capacity: 192000, configurable: false },
  { board: "ESP32-S3", vendorId: 0x303a, productId: 0x4001, rate: 16000, capacity: 4194304, configurable: true },
  { board: "RP2040", vendorId: 0xcafe, productId: 0x4030, rate: 48000, capacity: 212992, configurable: true },
])("$board USB preloads PCM and reconnects at $rate Hz while another device stays connected", async ({
  vendorId, productId, rate, capacity, configurable,
}) => {
  const samples = Uint8Array.from({ length: 5300 }, (_, index) => index % 251);
  const received = new Uint8Array(samples.byteLength);
  let offset = 0;
  let total = 0;
  let claimed = false;
  let switched = false;
  const esp32 = vendorId === 0x303a;
  const stereo = configurable && !esp32;
  let configuredRate: number = rate;
  let activeRate: number = rate;
  let configuredChannels = stereo ? 2 : 1;
  let activeChannels = configuredChannels;
  let preload = stereo ? 1 : configurable ? 2 : 3;
  let slowFirmwareRead = false;
  let reportedVersion: string | undefined = "0.1.10";
  let nextTrackCount = 0;
  const hasNextTrack = esp32 && configurable;
  const link = {
    vendorId, productId, serialNumber: "DEADBEEF1234", deviceVersionSubminor: 5,
    configuration: { interfaces: [
      { interfaceNumber: 0, alternate: { interfaceClass: 1 } },
      { interfaceNumber: 2, alternate: { interfaceClass: 255, interfaceSubclass: 66, interfaceProtocol: 1,
        endpoints: [{ direction: "out", type: "bulk", endpointNumber: 2 }] } },
    ] },
    opened: false,
    async open() { this.opened = true; claimed = false; },
    async close() { this.opened = false; claimed = false; },
    claimInterface: async (number: number) => { claimed = number === 2; },
    controlTransferIn: async (request: USBControlTransferParameters) => {
      if (!claimed || request.index !== 2) return { status: "stall" };
      if (request.request === 0x44 && reportedVersion) {
        if (slowFirmwareRead) await new Promise(resolve => setTimeout(resolve, 50));
        return { status: "ok", data: new DataView(new TextEncoder().encode(reportedVersion).buffer) };
      }
      if (request.request === 0x48 && configurable) {
        return { status: "ok", data: new DataView(Uint8Array.of(configuredRate & 0xff, configuredRate >> 8,
          Number(activeRate === configuredRate && activeChannels === configuredChannels)).buffer) };
      }
      if (request.request === 0x49 && stereo) {
        return { status: "ok", data: new DataView(Uint8Array.of(configuredChannels).buffer) };
      }
      if (request.request === 0x4c && hasNextTrack) {
        return { status: "ok", data: new DataView(Uint8Array.of(nextTrackCount).buffer) };
      }
      if (request.request !== 0x40) return { status: "stall" };
      const data = new DataView(new ArrayBuffer(40));
      data.setUint8(0, 6);
      data.setUint8(1, total ? 1 : 0);
      data.setUint32(4, total ? 1 : 0, true);
      data.setUint32(8, total, true);
      data.setUint32(12, offset, true);
      data.setUint32(20, offset, true);
      data.setUint32(24, capacity, true);
      data.setUint32(28, activeRate * 2 * activeChannels * preload, true);
      data.setUint16(36, activeRate, true);
      data.setUint8(39, 1);
      return { status: "ok", data };
    },
    controlTransferOut: async (request: USBControlTransferParameters, command: DataView) => {
      if (!claimed || request.index !== 2 || request.request !== 0x41) return { status: "stall" };
      const op = command.getUint8(0);
      const value = command.getUint32(1, true);
      if (op === (activeChannels === 2 ? 9 : 1)) total = value;
      if (op === 6) preload = value;
      if (op === 7) configuredRate = value;
      if (op === 8) {
        configuredRate = value & 0xffff;
        configuredChannels = value >>> 16;
      }
      return { status: "ok", bytesWritten: command.byteLength };
    },
    transferOut: async (endpoint: number, frame: Uint8Array) => {
      if (!claimed || endpoint !== 2 || frame.byteLength !== 4096) return { status: "stall" };
      const header = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const length = header.getUint32(8, true);
      if (header.getUint32(0, true) !== 1 || header.getUint32(4, true) !== offset ||
          offset + length > total || length > 4084) return { status: "stall" };
      received.set(frame.subarray(12, 12 + length), offset);
      offset += length;
      return { status: "ok", bytesWritten: frame.byteLength };
    },
  };
  const original = !esp32 ? link : {
    ...link, deviceVersionSubminor: 4,
    controlTransferIn: async (request: USBControlTransferParameters) => {
      const result = await link.controlTransferIn(request);
      if (request.request === 0x40) result.data?.setUint16(36, 16000, true);
      if (request.request === 0x48) result.data?.setUint8(2, 0);
      return result;
    },
    controlTransferOut: async (request: USBControlTransferParameters) => {
      if (!claimed || request.index !== 2 || request.request !== 0x43) return { status: "stall" };
      switched = true;
      return { status: "ok", bytesWritten: 0 };
    },
  };
  let peerSuffix = "5678";
  let peerRestarts = 0;
  const peer = {
    ...link, serialNumber: "DEADBEEF5678",
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async claimInterface() {},
    async controlTransferIn(request: USBControlTransferParameters) {
      if (!this.opened) return { status: "stall" };
      if (request.request === 0x45) {
        return { status: "ok", data: new DataView(new TextEncoder().encode(this.serialNumber + peerSuffix).buffer) };
      }
      if (request.request === 0x46) return { status: "ok", data: new DataView(Uint8Array.of(1).buffer) };
      if (request.request === 0x48 && configurable) {
        return { status: "ok", data: new DataView(Uint8Array.of(rate & 0xff, rate >> 8, 1).buffer) };
      }
      if (request.request !== 0x40) return { status: "stall" };
      const data = new DataView(new ArrayBuffer(40));
      data.setUint8(0, 6);
      data.setUint32(4, 42, true);
      data.setUint32(24, capacity, true);
      data.setUint32(28, rate * 2 * 3, true);
      data.setUint16(36, rate, true);
      data.setUint8(39, 1);
      return { status: "ok", data };
    },
    async controlTransferOut(request: USBControlTransferParameters, value?: DataView | Uint8Array) {
      if (!this.opened) throw new Error("Command sent to a closed device");
      if (request.request === 0x46 && !value) {
        peerRestarts++;
        return { status: "ok", bytesWritten: 0 };
      }
      if (request.request !== 0x45 || !value) throw new Error("Unexpected control request");
      peerSuffix = new TextDecoder().decode(value);
      return { status: "ok", bytesWritten: value.byteLength };
    },
    async transferOut() { throw new Error("Audio sent to the wrong device"); },
  };
  let selection = original;
  const selected = new Set<string>();
  const usb = Object.assign(new EventTarget(), {
    requestDevice: async ({ filters }: USBDeviceRequestOptions) => {
      if (selected.has(selection.serialNumber)) throw new Error("Unexpected device chooser during reconnect");
      expect(filters).toContainEqual({ vendorId, productId, classCode: 0xff, subclassCode: 0x42, protocolCode: 1 });
      selected.add(selection.serialNumber);
      return selection;
    },
    getDevices: async () => [switched ? link : original, peer],
  });
  Object.defineProperty(navigator, "usb", { configurable: true, value: usb });
  const unplug = () => usb.dispatchEvent(Object.assign(new Event("disconnect"), { device: link }));
  try {
    const target = await chooseDevice("usb");
    let disconnected = false;
    await expect(connect(target, () => {}, "1.0.0")).rejects.toThrow(ProtocolError);
    expect(switched).toBe(false);
    expect(original.opened).toBe(false);
    if (!configurable && !esp32) {
      const nativeTimeout = globalThis.setTimeout;
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(nativeTimeout, {
        apply(target, thisArg, [callback, delay, ...args]) {
          return Reflect.apply(target, thisArg, [callback, delay === 15000 ? 5 : delay, ...args]);
        },
      }));
      slowFirmwareRead = true;
      try {
        await expect(connect(target, () => {}, "0.2.0")).rejects.toThrow(messages.errors.usbTimeout);
        expect(link.opened).toBe(false);
      } finally {
        slowFirmwareRead = false;
        timer.mockRestore();
      }
    }
    let notifyNextTrack!: () => void;
    const nextTrack = new Promise<void>(resolve => { notifyNextTrack = resolve; });
    const connected = await connect(target, () => { disconnected = true; }, "0.2.0", false, undefined, undefined,
      hasNextTrack ? notifyNextTrack : undefined);
    expect(connected.sampleRate).toBe(rate);
    expect(switched).toBe(esp32);
    expect(connected.supportsSampleRate).toBe(configurable);
    expect(connected.supportsChannels).toBe(stereo);
    expect(connected.channels).toBe(stereo ? 2 : 1);
    expect(connected.firmwareVersion).toBe("0.1.10");
    expect(connected.rename).toBeUndefined();
    expect(connected.restart).toBeUndefined();
    selection = peer;
    const otherTarget = await chooseDevice("usb");
    const other = await connect(otherTarget, () => {}, "0.2.0");
    expect(other.deviceName?.suffix).toBe("5678");
    if (!other.rename) throw new Error("Device naming capability was not detected");
    await expect(other.rename("pico!")).rejects.toThrow(messages.deviceRename.invalid);
    expect((await other.rename("pico")).suffix).toBe("pico");
    if (!other.restart) throw new Error("Device restart capability was not detected");
    await other.restart();
    expect(peerRestarts).toBe(1);
    await prepare(connected, samples.buffer, stereo ? 1 : configurable ? 2 : 3, new AbortController().signal, () => {});
    expect(received).toEqual(samples);
    if (hasNextTrack) {
      nextTrackCount++;
      await nextTrack;
    }
    unplug();
    expect(disconnected).toBe(true);
    reportedVersion = undefined;
    const reconnected = await connect(target, () => {}, "0.2.0", true);
    expect(reconnected.firmwareVersion).toBeUndefined();
    expect((await reconnected.readAudio()).received).toBe(samples.byteLength);
    expect((await other.readAudio()).session).toBe(42);
    if (configurable) {
      if (stereo) await reconnected.control("format", (1 << 16) | 32000);
      else await reconnected.control("sampleRate", 32000);
      await reconnected.close();
      const reconnecting = connect(target, () => {}, "0.2.8", true, undefined,
        stereo ? { sampleRate: 32000, channels: 1 } : { sampleRate: 32000 });
      await new Promise(resolve => setTimeout(resolve, 10));
      activeRate = configuredRate;
      activeChannels = configuredChannels;
      const updated = await reconnecting;
      expect(updated.sampleRate).toBe(32000);
      expect(updated.channels).toBe(1);
      expect((await updated.readAudio()).sampleRate).toBe(32000);
      expect((await other.readAudio()).session).toBe(42);
      await updated.close();
    }
    await other.close();
    const reopened = await connect(otherTarget, () => {}, "0.2.0", true);
    expect(reopened.deviceName).toEqual({ serial: peer.serialNumber, suffix: "pico" });
    await reopened.close();
  } finally {
    unplug();
    Reflect.deleteProperty(navigator, "usb");
  }
});
