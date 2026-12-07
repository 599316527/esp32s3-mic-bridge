import { expect, spyOn, test } from "bun:test";
import { connect, ProtocolError, readAudio } from "./api";
import { messages } from "./i18n";
import { prepare } from "./upload";

test.each([
  { board: "ESP32-S3", vendorId: 0x303a, productId: 0x4001, rate: 48000, capacity: 4194304 },
  { board: "RP2040", vendorId: 0xcafe, productId: 0x4030, rate: 16000, capacity: 192000 },
])("$board USB preloads the complete PCM and reconnects at $rate Hz", async ({ vendorId, productId, rate, capacity }) => {
  const samples = Uint8Array.from({ length: 5300 }, (_, index) => index % 251);
  const received = new Uint8Array(samples.byteLength);
  let offset = 0;
  let total = 0;
  let claimed = false;
  let switched = false;
  let slowFirmwareRead = false;
  let reportedVersion: string | undefined = "0.1.10";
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
      if (request.request !== 0x40) return { status: "stall" };
      const data = new DataView(new ArrayBuffer(40));
      data.setUint8(0, 6);
      data.setUint8(1, total ? 1 : 0);
      data.setUint32(4, total ? 1 : 0, true);
      data.setUint32(8, total, true);
      data.setUint32(12, offset, true);
      data.setUint32(20, offset, true);
      data.setUint32(24, capacity, true);
      data.setUint32(28, rate * 2 * 3, true);
      data.setUint16(36, rate, true);
      data.setUint8(39, 1);
      return { status: "ok", data };
    },
    controlTransferOut: async (request: USBControlTransferParameters, command: DataView) => {
      if (!claimed || request.index !== 2 || request.request !== 0x41) return { status: "stall" };
      if (command.getUint8(0) === 1) total = command.getUint32(1, true);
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
  const original = rate === 16000 ? link : {
    ...link, deviceVersionSubminor: 4,
    controlTransferIn: async (request: USBControlTransferParameters) => {
      const result = await link.controlTransferIn(request);
      if (request.request === 0x40) result.data?.setUint16(36, 16000, true);
      return result;
    },
    controlTransferOut: async (request: USBControlTransferParameters) => {
      if (!claimed || request.index !== 2 || request.request !== 0x43) return { status: "stall" };
      switched = true;
      return { status: "ok", bytesWritten: 0 };
    },
  };
  let selected = false;
  const usb = Object.assign(new EventTarget(), {
    requestDevice: async ({ filters }: USBDeviceRequestOptions) => {
      if (selected) throw new Error("Unexpected device chooser during reconnect");
      expect(filters).toContainEqual({ vendorId, productId, classCode: 0xff, subclassCode: 0x42, protocolCode: 1 });
      selected = true;
      return original;
    },
    getDevices: async () => [switched ? link : original],
  });
  Object.defineProperty(navigator, "usb", { configurable: true, value: usb });
  const unplug = () => usb.dispatchEvent(Object.assign(new Event("disconnect"), { device: link }));
  try {
    let disconnected = false;
    await expect(connect("usb", () => {}, "1.0.0")).rejects.toThrow(ProtocolError);
    expect(switched).toBe(false);
    expect(original.opened).toBe(false);
    if (rate === 16000) {
      const nativeTimeout = globalThis.setTimeout;
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(nativeTimeout, {
        apply(target, thisArg, [callback, delay, ...args]) {
          return Reflect.apply(target, thisArg, [callback, delay === 15000 ? 5 : delay, ...args]);
        },
      }));
      slowFirmwareRead = true;
      try {
        await expect(connect("usb", () => {}, "0.2.0")).rejects.toThrow(messages.errors.usbTimeout);
        expect(link.opened).toBe(false);
      } finally {
        slowFirmwareRead = false;
        timer.mockRestore();
      }
    }
    const connected = await connect("usb", () => { disconnected = true; }, "0.2.0");
    expect(connected.sampleRate).toBe(rate);
    expect(switched).toBe(rate === 48000);
    expect(connected.firmwareVersion).toBe("0.1.10");
    await prepare(samples.buffer, 3, new AbortController().signal, () => {});
    expect(received).toEqual(samples);
    unplug();
    expect(disconnected).toBe(true);
    reportedVersion = undefined;
    expect((await connect("usb", () => {}, "0.2.0")).firmwareVersion).toBeUndefined();
    expect((await readAudio()).received).toBe(samples.byteLength);
  } finally {
    unplug();
    Reflect.deleteProperty(navigator, "usb");
  }
});
