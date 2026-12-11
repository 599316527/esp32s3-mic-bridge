import { bytesToHex } from "@noble/hashes/utils.js";
import type { FlashProgress } from "./firmware";
import { picoBootDevice, type FirmwareVersions } from "./firmware-version";
import { messages } from "./i18n";
import { LocalizedError } from "./ui-error";

const flashStart = 0x10000000;
const flashSector = 4096;
const picoFlashBytes = 2 * 1024 * 1024;
const uf2Block = 512;
const uf2Payload = 256;
const command = { exclusive: 0x01, reboot: 0x02, erase: 0x03, read: 0x84, write: 0x05, exitXip: 0x06 };

export function decodePicoUf2(buffer: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const count = buffer.byteLength / uf2Block;
  if (!Number.isInteger(count) || count === 0 || count * uf2Payload > picoFlashBytes) {
    throw new LocalizedError(messages.flash.invalid);
  }
  const image = new Uint8Array(count * uf2Payload);
  for (let index = 0; index < count; index++) {
    const block = new DataView(buffer, index * uf2Block, uf2Block);
    const word = (offset: number) => block.getUint32(offset, true);
    if (word(0) !== 0x0a324655 || word(4) !== 0x9e5d5157 || word(508) !== 0x0ab16f30 ||
        word(8) !== 0x2000 || word(12) !== flashStart + index * uf2Payload || word(16) !== uf2Payload ||
        word(20) !== index || word(24) !== count || word(28) !== 0xe48bff56) {
      throw new LocalizedError(messages.flash.invalid);
    }
    image.set(new Uint8Array(buffer, block.byteOffset + 32, uf2Payload), index * uf2Payload);
  }
  return image;
}

async function programPico(device: USBDevice, image: Uint8Array<ArrayBuffer>,
  update: (progress: FlashProgress) => void, signal: AbortSignal, eraseAll: boolean): Promise<void> {
  update({ phase: "connecting" });
  await device.open();
  signal.throwIfAborted();
  if (!device.configuration) await device.selectConfiguration(1);
  signal.throwIfAborted();
  const port = device.configuration?.interfaces.find(({ alternate }) =>
    alternate.interfaceClass === 0xff && alternate.endpoints.some(endpoint => endpoint.type === "bulk"));
  const input = port?.alternate.endpoints.find(endpoint => endpoint.type === "bulk" && endpoint.direction === "in");
  const output = port?.alternate.endpoints.find(endpoint => endpoint.type === "bulk" && endpoint.direction === "out");
  if (!port || !input || !output) throw new LocalizedError(messages.flash.picoConnectFailed);
  await device.claimInterface(port.interfaceNumber);
  signal.throwIfAborted();
  const reset = await device.controlTransferOut({
    requestType: "vendor", recipient: "interface", request: 0x41, index: port.interfaceNumber, value: 0,
  });
  if (reset.status !== "ok") throw new LocalizedError(messages.flash.picoConnectFailed);

  const send = async (data: Uint8Array<ArrayBuffer>): Promise<void> => {
    signal.throwIfAborted();
    const result = await device.transferOut(output.endpointNumber, data);
    if (result.status !== "ok" || result.bytesWritten !== data.byteLength) throw new Error("PICOBOOT short or failed write");
  };
  const receive = async (length: number): Promise<DataView> => {
    signal.throwIfAborted();
    const result = await device.transferIn(input.endpointNumber, length || 1);
    if (result.status !== "ok" || result.data?.byteLength !== length) throw new Error("PICOBOOT unexpected reply");
    return result.data;
  };
  let token = 0;
  const execute = async (opcode: number, args: number[], argSize: number, length = 0,
    payload?: Uint8Array<ArrayBuffer>): Promise<DataView | undefined> => {
    const packet = new Uint8Array(32);
    const header = new DataView(packet.buffer);
    header.setUint32(0, 0x431fd10b, true);
    header.setUint32(4, ++token, true);
    header.setUint8(8, opcode);
    header.setUint8(9, argSize);
    header.setUint32(12, length, true);
    args.forEach((arg, index) => header.setUint32(16 + index * 4, arg, true));
    await send(packet);
    if (opcode === command.read) {
      const data = await receive(length);
      await send(new Uint8Array(1));
      return data;
    }
    if (payload) await send(payload);
    await receive(0);
    return undefined;
  };

  await execute(command.exclusive, [2], 1);
  await execute(command.exitXip, [], 0);
  if (eraseAll) {
    update({ phase: "erasing" });
    try {
      await execute(command.erase, [flashStart, picoFlashBytes], 8);
    } catch (error) {
      throw new LocalizedError(messages.flash.eraseFailed, { cause: error });
    }
    update({ phase: "writing", percent: 0 });
  } else {
    update({ phase: "writing", percent: 0 });
    await execute(command.erase, [flashStart, Math.ceil(image.byteLength / flashSector) * flashSector], 8);
  }
  for (let offset = 0; offset < image.byteLength; offset += flashSector) {
    const chunk = image.subarray(offset, offset + flashSector);
    await execute(command.write, [flashStart + offset, chunk.byteLength], 8, chunk.byteLength, chunk);
    update({ phase: "writing", percent: Math.floor(100 * (offset + chunk.byteLength) / image.byteLength) });
  }
  update({ phase: "verifying" });
  for (let offset = 0; offset < image.byteLength; offset += flashSector) {
    const chunk = image.subarray(offset, offset + flashSector);
    const data = await execute(command.read, [flashStart + offset, chunk.byteLength], 8, chunk.byteLength);
    if (!data || !chunk.every((byte, index) => byte === data.getUint8(index))) {
      throw new LocalizedError(messages.flash.picoVerifyFailed);
    }
  }
  await execute(command.reboot, [0, 0, 500], 12);
}

export async function flashPicoFirmware(device: USBDevice, firmware: NonNullable<FirmwareVersions["pico"]>,
  update: (progress: FlashProgress) => void, eraseAll = false): Promise<void> {
  if (device.vendorId !== picoBootDevice.vendorId || device.productId !== picoBootDevice.productId) {
    throw new LocalizedError(messages.flash.picoConnectFailed);
  }
  const download = AbortSignal.timeout(60000);
  let uf2: ArrayBuffer;
  try {
    const response = await fetch("/micbridge-rp2040.uf2", { cache: "no-store", signal: download });
    if (!response.ok) throw new LocalizedError(messages.flash.unavailable);
    uf2 = await response.arrayBuffer();
  } catch (error) {
    const message = download.aborted ? messages.flash.downloadTimedOut : messages.flash.unavailable;
    throw new LocalizedError(message, { cause: error });
  }
  if (bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", uf2))) !== firmware.sha256) {
    throw new LocalizedError(messages.flash.versionChanged);
  }
  const image = decodePicoUf2(uf2);
  const signal = AbortSignal.timeout(eraseAll ? 120000 : 60000);
  const events = new AbortController();
  let connecting = true;
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new LocalizedError(messages.flash.picoTimeout)), { signal: events.signal });
  });
  const running = programPico(device, image, progress => {
    connecting = progress.phase === "connecting";
    if (!signal.aborted) update(progress);
  }, signal, eraseAll).finally(() => {
    if (device.opened) void device.close().catch(error => console.warn(error));
  });
  try {
    await Promise.race([running, timeout]);
  } catch (error) {
    if (signal.aborted && device.opened) void device.close().catch(closeError => console.warn(closeError));
    if (error instanceof LocalizedError) throw error;
    throw new LocalizedError(connecting ? messages.flash.picoConnectFailed : messages.flash.writeFailed, { cause: error });
  } finally {
    events.abort();
  }
}
