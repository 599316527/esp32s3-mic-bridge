import { decodeFirmwareVersion } from "./firmware-version";
import { messages } from "./i18n";
import { LocalizedError } from "./ui-error";

const filter = { vendorId: 0x303a, productId: 0x4001, classCode: 0xff, subclassCode: 0x42, protocolCode: 1 };
const frameBytes = 4096;
const frameHeader = 12;
export const usbPayloadBytes = frameBytes - frameHeader;
let serial: string | null = null;

class UsbConnectionError extends LocalizedError {
  constructor(message: string) { super(message); this.name = "UsbConnectionError"; }
}

async function openUsbDevice(usb: USB, device: USBDevice, onDisconnect: () => void) {
  await device.open();
  const events = new AbortController();
  const close = async (): Promise<void> => {
    events.abort();
    if (device.opened) await device.close();
  };
  try {
    if (!device.configuration) await device.selectConfiguration(1);
    const match = device.configuration?.interfaces.find(({ alternate }) =>
      alternate.interfaceClass === filter.classCode && alternate.interfaceSubclass === filter.subclassCode &&
      alternate.interfaceProtocol === filter.protocolCode);
    const endpoint = match?.alternate.endpoints.find(({ direction, type }) => direction === "out" && type === "bulk");
    if (!match || !endpoint) throw new UsbConnectionError(messages.errors.usbDeviceMissing);
    await device.claimInterface(match.interfaceNumber);
    serial = device.serialNumber;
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
    await close();
    throw error;
  }
}

export async function connectUsb(onDisconnect: () => void, verifyFirmware: (version: string | undefined) => void,
  rememberedOnly: boolean) {
  const usb = navigator.usb;
  if (!usb) throw new UsbConnectionError(messages.errors.usbUnavailable);
  const remembered = serial === null ? undefined :
    (await usb.getDevices()).find(device => device.serialNumber === serial &&
      device.vendorId === filter.vendorId && device.productId === filter.productId);
  let device: USBDevice;
  if (rememberedOnly && !remembered) throw new UsbConnectionError(messages.errors.usbDeviceMissing);
  try {
    device = remembered ?? await usb.requestDevice({ filters: [filter] });
  } catch (error) {
    if ((error instanceof DOMException && error.name === "NotFoundError") ||
        (error instanceof Error && error.message === "User cancelled the requestDevice() chooser.")) {
      throw new UsbConnectionError(messages.errors.deviceChooserCancelled);
    }
    throw error;
  }
  const link = await openUsbDevice(usb, device, onDisconnect);
  let firmwareVersion: string | undefined;
  try {
    firmwareVersion = await link.readFirmwareVersion();
    verifyFirmware(firmwareVersion);
    const status = await link.readStatus();
    if (status.byteLength !== 40 || status.getUint8(0) !== 6 || status.getUint16(36, true) === 48000) {
      return { ...link, firmwareVersion };
    }
    await link.selectUsbMode();
  } catch (error) {
    await link.close();
    throw error;
  }
  await link.close();
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    const updated = (await usb.getDevices()).find(candidate =>
      candidate.serialNumber === device.serialNumber && candidate.vendorId === device.vendorId &&
      candidate.productId === device.productId && candidate.deviceVersionSubminor !== device.deviceVersionSubminor);
    if (updated) return { ...await openUsbDevice(usb, updated, onDisconnect), firmwareVersion };
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  throw new UsbConnectionError(messages.errors.usbTimeout);
}
