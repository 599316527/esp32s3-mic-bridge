import { decodeFirmwareVersion } from "./firmware-version";
import { messages } from "./i18n";
import { LocalizedError } from "./ui-error";

const audioInterface = { classCode: 0xff, subclassCode: 0x42, protocolCode: 1 };
const esp32 = { vendorId: 0x303a, productId: 0x4001 };
const rp2040 = { vendorId: 0xcafe, productId: 0x4030 };
const filters = [esp32, rp2040].map(ids => ({ ...ids, ...audioInterface }));
const frameBytes = 4096;
const frameHeader = 12;
export const usbPayloadBytes = frameBytes - frameHeader;
let previousDevice: USBDevice | undefined;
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
  const close = async (): Promise<void> => {
    events.abort();
    if (deviceOpenings.get(device) === opening && device.opened) await (closing ??= device.close());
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
    const serial = device.serialNumber;
    usb.addEventListener("disconnect", event => {
      if (event.device !== device) return;
      events.abort();
      onDisconnect();
    }, { signal: events.signal });
    const request = (code: number): USBControlTransferParameters => ({
      requestType: "vendor", recipient: "interface", request: code, index: match.interfaceNumber, value: 0,
    });
    return {
      deviceId: serial ?? undefined,
      name: serial ? `MicBridge-${serial.slice(-4).toUpperCase()}` : device.productName ?? undefined,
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

export async function connectUsb(onDisconnect: () => void, verifyFirmware: (version: string | undefined) => void,
  rememberedOnly: boolean) {
  const usb = navigator.usb;
  if (!usb) throw new UsbConnectionError(messages.errors.usbUnavailable);
  const previous = previousDevice;
  const remembered = previous?.serialNumber ? (await usb.getDevices()).find(device =>
    device.serialNumber === previous.serialNumber && sameProduct(device, previous)) : undefined;
  let device: USBDevice;
  if (rememberedOnly && !remembered) throw new UsbConnectionError(messages.errors.usbDeviceMissing);
  try {
    device = remembered ?? await usb.requestDevice({ filters });
  } catch (error) {
    if ((error instanceof DOMException && error.name === "NotFoundError") ||
        (error instanceof Error && error.message === "User cancelled the requestDevice() chooser.")) {
      throw new UsbConnectionError(messages.errors.deviceChooserCancelled);
    }
    throw error;
  }
  previousDevice = device;
  const opening = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new UsbConnectionError(messages.errors.usbTimeout);
      opening.abort(error);
      reject(error);
    }, 15000);
  });
  try {
    return await Promise.race([initializeUsb(usb, device, onDisconnect, verifyFirmware, opening.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function initializeUsb(usb: USB, device: USBDevice, onDisconnect: () => void,
  verifyFirmware: (version: string | undefined) => void, opening: AbortSignal) {
  const link = await openUsbDevice(usb, device, onDisconnect, opening);
  let firmwareVersion: string | undefined;
  try {
    firmwareVersion = await link.readFirmwareVersion();
    opening.throwIfAborted();
    verifyFirmware(firmwareVersion);
    const status = await link.readStatus();
    opening.throwIfAborted();
    if (sameProduct(device, rp2040) || status.byteLength !== 40 || status.getUint8(0) !== 6 ||
      status.getUint16(36, true) === 48000) {
      return { ...link, firmwareVersion };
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
      candidate.serialNumber === device.serialNumber && candidate.vendorId === device.vendorId &&
      candidate.productId === device.productId && candidate.deviceVersionSubminor !== device.deviceVersionSubminor);
    opening.throwIfAborted();
    if (updated) {
      const ready = await openUsbDevice(usb, updated, onDisconnect, opening);
      previousDevice = updated;
      return { ...ready, firmwareVersion };
    }
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  throw new UsbConnectionError(messages.errors.usbTimeout);
}
