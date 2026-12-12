import { decodeFirmwareVersion } from "./firmware-version";
import { messages } from "./i18n";
import type { AudioChannels, ExpectedAudioFormat } from "./pcm";
import { LocalizedError } from "./ui-error";

const audioInterface = { classCode: 0xff, subclassCode: 0x42, protocolCode: 1 };
const esp32 = { vendorId: 0x303a, productId: 0x4001 };
const rp2040 = { vendorId: 0xcafe, productId: 0x4030 };
const filters = [esp32, rp2040].map(ids => ({ ...ids, ...audioInterface }));
const frameBytes = 4096;
const frameHeader = 12;
export const usbPayloadBytes = frameBytes - frameHeader;
const deviceOpenings = new WeakMap<USBDevice, AbortSignal>();

function sameProduct(device: USBDevice, ids: { vendorId: number; productId: number }): boolean {
  return device.vendorId === ids.vendorId && device.productId === ids.productId;
}

class UsbConnectionError extends LocalizedError {
  constructor(message: string) { super(message); this.name = "UsbConnectionError"; }
}

async function openUsbDevice(usb: USB, device: USBDevice, onDisconnect: () => void, opening: AbortSignal) {
  deviceOpenings.set(device, opening);
  const events = new AbortController();
  let closing: Promise<void> | undefined;
  let releaseStreamButton: (() => Promise<void>) | undefined;
  const close = async (graceful = false): Promise<void> => {
    events.abort();
    if (deviceOpenings.get(device) !== opening || !device.opened) return;
    const release = releaseStreamButton;
    await (closing ??= (async () => {
      try {
        if (graceful && release) await release();
      } finally {
        if (deviceOpenings.get(device) === opening && device.opened) await device.close();
      }
    })());
  };
  opening.addEventListener("abort", () => void close().catch(error => console.warn(error)),
    { once: true, signal: events.signal });
  try {
    await device.open();
    opening.throwIfAborted();
    if (!device.configuration) await device.selectConfiguration(1);
    opening.throwIfAborted();
    const match = device.configuration?.interfaces.find(({ alternate }) =>
      alternate.interfaceClass === audioInterface.classCode && alternate.interfaceSubclass === audioInterface.subclassCode &&
      alternate.interfaceProtocol === audioInterface.protocolCode);
    const endpoint = match?.alternate.endpoints.find(({ direction, type }) => direction === "out" && type === "bulk");
    if (!match || !endpoint) throw new UsbConnectionError(messages.errors.usbDeviceMissing);
    await device.claimInterface(match.interfaceNumber);
    opening.throwIfAborted();
    usb.addEventListener("disconnect", event => {
      if (event.device !== device) return;
      events.abort();
      onDisconnect();
    }, { signal: events.signal });
    const request = (code: number): USBControlTransferParameters => ({
      requestType: "vendor", recipient: "interface", request: code, index: match.interfaceNumber, value: 0,
    });
    return {
      close,
      async readFirmwareVersion(): Promise<string | undefined> {
        const result = await device.controlTransferIn(request(0x44), 32);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.errors.usbTransferFailed);
        return decodeFirmwareVersion(result.data);
      },
      async readStatus(): Promise<DataView> {
        const result = await device.controlTransferIn(request(0x40), 40);
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.errors.usbTransferFailed);
        return result.data;
      },
      async readProfile(): Promise<DataView | undefined> {
        const result = await device.controlTransferIn(request(0x48), 3);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || result.data?.byteLength !== 3) {
          throw new UsbConnectionError(messages.errors.usbTransferFailed);
        }
        return result.data;
      },
      async readChannels(): Promise<AudioChannels | undefined> {
        const result = await device.controlTransferIn(request(0x49), 1);
        if (result.status === "stall") return undefined;
        const count = result.data?.byteLength === 1 && result.data.getUint8(0);
        if (result.status !== "ok" || (count !== 1 && count !== 2)) {
          throw new UsbConnectionError(messages.errors.usbTransferFailed);
        }
        return count;
      },
      async readStreamRequest(): Promise<DataView | undefined> {
        const result = await device.controlTransferIn(request(0x47), 1);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.errors.usbTransferFailed);
        releaseStreamButton ??= async () => {
          const released = await device.controlTransferOut(request(0x47));
          if (released.status !== "ok") throw new UsbConnectionError(messages.errors.usbTransferFailed);
        };
        return result.data;
      },
      async readNextTrackRequest(): Promise<DataView | undefined> {
        const result = await device.controlTransferIn(request(0x4c), 1);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.errors.usbTransferFailed);
        return result.data;
      },
      async readStore(): Promise<DataView | undefined> {
        const result = await device.controlTransferIn(request(0x4a), 20);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.deviceDownload.failed);
        return result.data;
      },
      async readStoreSegments(sector: number): Promise<DataView | undefined> {
        const result = await device.controlTransferIn({ ...request(0x4b), value: sector }, 128);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.deviceDownload.spaceFailed);
        return result.data;
      },
      async writeStore(value: Uint8Array<ArrayBuffer>): Promise<void> {
        const result = await device.controlTransferOut(request(0x4a), value);
        if (result.status !== "ok" || result.bytesWritten !== value.byteLength) {
          throw new UsbConnectionError(messages.deviceDownload.failed);
        }
      },
      async readName(): Promise<DataView | undefined> {
        const result = await device.controlTransferIn(request(0x45), 28);
        if (result.status === "stall") return undefined;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.errors.usbTransferFailed);
        return result.data;
      },
      async writeName(value: Uint8Array<ArrayBuffer>): Promise<void> {
        const result = await device.controlTransferOut(request(0x45), value);
        if (result.status !== "ok" || result.bytesWritten !== value.byteLength) {
          throw new UsbConnectionError(messages.deviceRename.failed);
        }
      },
      async supportsRestart(): Promise<boolean> {
        const result = await device.controlTransferIn(request(0x46), 1);
        if (result.status === "stall") return false;
        if (result.status !== "ok" || !result.data) throw new UsbConnectionError(messages.errors.usbTransferFailed);
        return result.data.byteLength === 1 && result.data.getUint8(0) === 1;
      },
      async restart(): Promise<void> {
        const result = await device.controlTransferOut(request(0x46));
        if (result.status !== "ok") throw new UsbConnectionError(messages.deviceRestart.failed);
      },
      async selectUsbMode(): Promise<void> {
        const result = await device.controlTransferOut(request(0x43));
        if (result.status !== "ok") throw new UsbConnectionError(messages.errors.commandConflict);
      },
      async writeCommand(value: DataView<ArrayBuffer>): Promise<void> {
        const result = await device.controlTransferOut(request(0x41), value);
        if (result.status !== "ok" || result.bytesWritten !== value.byteLength) {
          throw new UsbConnectionError(messages.errors.usbTransferFailed);
        }
      },
      async writePacket(packet: Uint8Array<ArrayBuffer>): Promise<void> {
        const frame = new Uint8Array(frameBytes);
        frame.set(packet.subarray(0, 8));
        new DataView(frame.buffer).setUint32(8, packet.byteLength - 8, true);
        frame.set(packet.subarray(8), frameHeader);
        const result = await device.transferOut(endpoint.endpointNumber, frame);
        if (result.status !== "ok" || result.bytesWritten !== frame.byteLength) {
          throw new UsbConnectionError(messages.errors.usbTransferFailed);
        }
      },
    };
  } catch (error) {
    void close().catch(closeError => console.warn(closeError));
    throw error;
  }
}

export function chooseUsb(): Promise<USBDevice> {
  const usb = navigator.usb;
  if (!usb) throw new UsbConnectionError(messages.errors.usbUnavailable);
  return usb.requestDevice({ filters });
}

export async function connectUsb(target: USBDevice, onDisconnect: () => void,
  verifyFirmware: (version: string | undefined) => void, reconnect: boolean, expectedFormat?: ExpectedAudioFormat) {
  const usb = navigator.usb;
  if (!usb) throw new UsbConnectionError(messages.errors.usbUnavailable);
  const opening = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new UsbConnectionError(messages.errors.usbTimeout);
      opening.abort(error);
      reject(error);
    }, 15000);
  });
  const connect = async () => {
    const findDevice = async () => (await usb.getDevices()).find(candidate =>
      candidate.serialNumber === target.serialNumber && sameProduct(candidate, target));
    if (expectedFormat === undefined) {
      const device = reconnect ? await findDevice() : target;
      if (!device) throw new UsbConnectionError(messages.errors.usbDeviceMissing);
      return initializeUsb(usb, device, onDisconnect, verifyFirmware, opening.signal);
    }
    while (true) {
      opening.signal.throwIfAborted();
      const device = await findDevice();
      if (device) {
        try {
          const ready = await initializeUsb(usb, device, onDisconnect, verifyFirmware, opening.signal, expectedFormat);
          if (ready) return ready;
        } catch (error) {
          if (!(error instanceof DOMException && (error.name === "NetworkError" || error.name === "NotFoundError"))) throw error;
        }
      }
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
  };
  try {
    const ready = await Promise.race([connect(), timeout]);
    if (!ready) throw new UsbConnectionError(messages.errors.usbDeviceMissing);
    return ready;
  } finally {
    clearTimeout(timer);
  }
}

async function initializeUsb(usb: USB, device: USBDevice, onDisconnect: () => void,
  verifyFirmware: (version: string | undefined) => void, opening: AbortSignal, expectedFormat?: ExpectedAudioFormat) {
  const link = await openUsbDevice(usb, device, onDisconnect, opening);
  let firmwareVersion: string | undefined;
  try {
    firmwareVersion = await link.readFirmwareVersion();
    opening.throwIfAborted();
    verifyFirmware(firmwareVersion);
    const profile = await link.readProfile();
    opening.throwIfAborted();
    if (expectedFormat) {
      if (profile?.getUint16(0, true) === expectedFormat.sampleRate && profile.getUint8(2) === 1 &&
          (expectedFormat.channels === undefined || await link.readChannels() === expectedFormat.channels)) {
        return { ...link, firmwareVersion };
      }
      await link.close();
      return undefined;
    }
    if (profile?.getUint8(2) === 1 || (!profile && sameProduct(device, rp2040))) {
      return { ...link, firmwareVersion };
    }
    if (!profile) {
      const status = await link.readStatus();
      if (status.byteLength !== 40 || status.getUint8(0) !== 6 || status.getUint16(36, true) === 48000) {
        return { ...link, firmwareVersion };
      }
    }
    await link.selectUsbMode();
    opening.throwIfAborted();
  } catch (error) {
    void link.close().catch(closeError => console.warn(closeError));
    throw error;
  }
  await link.close();
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    const updated = (await usb.getDevices()).find(candidate =>
      candidate.serialNumber === device.serialNumber && sameProduct(candidate, device));
    opening.throwIfAborted();
    if (updated) {
      try {
        const ready = await openUsbDevice(usb, updated, onDisconnect, opening);
        let matched = false;
        try {
          const profile = await ready.readProfile();
          matched = profile?.getUint8(2) === 1 || (!profile &&
              (updated.deviceVersionSubminor !== device.deviceVersionSubminor ||
                updated.deviceVersionMinor !== device.deviceVersionMinor));
          if (matched) return { ...ready, firmwareVersion };
        } finally {
          if (!matched) await ready.close();
        }
      } catch (error) {
        if (!(error instanceof DOMException && (error.name === "NetworkError" || error.name === "NotFoundError"))) throw error;
      }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  throw new UsbConnectionError(messages.errors.usbTimeout);
}
