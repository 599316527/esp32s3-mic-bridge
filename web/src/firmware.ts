import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ESPRESSIF_VID, ESPLoader, Transport, USB_JTAG_SERIAL_PID } from "esptool-js";
import { z } from "zod";
import { firmwareVersionSchema } from "./firmware-version";
import { messages } from "./i18n";
import { LocalizedError } from "./ui-error";

export { flashPicoFirmware } from "./firmware-pico";
export { LocalizedError as FlashError } from "./ui-error";

const firmwareSchema = z.object({
  version: firmwareVersionSchema,
  chip: z.literal("esp32s3"),
  flash_size: z.literal("16MB"),
  flash_mode: z.literal("dio"),
  flash_freq: z.literal("80m"),
  parts: z.array(z.object({
    address: z.number().int().nonnegative().multipleOf(4096),
    data: z.string().min(1),
  })).length(3),
});

export class FirmwareError extends LocalizedError {}

async function restartBoard(transport: Transport): Promise<void> {
  await transport.setSignals(false, true);
  await new Promise<void>(resolve => setTimeout(resolve, 100));
  await transport.setSignals(false, false);
}

export type FlashProgress =
  | { readonly phase: "connecting" | "erasing" | "verifying" }
  | { readonly phase: "writing"; readonly percent: number };

export async function flashFirmware(port: SerialPort, expectedVersion: string,
  update: (state: FlashProgress) => void, eraseAll = false): Promise<void> {
  const signal = AbortSignal.timeout(60000);
  let manifest: unknown;
  try {
    const response = await fetch("/firmware.json", { cache: "no-store", signal });
    if (!response.ok) throw new FirmwareError(messages.flash.unavailable);
    manifest = await response.json();
  } catch (error) {
    if (signal.aborted) throw new FirmwareError(messages.flash.downloadTimedOut, { cause: error });
    if (error instanceof FirmwareError) throw error;
    const message = error instanceof SyntaxError ? messages.flash.invalid : messages.flash.unavailable;
    throw new FirmwareError(message, { cause: error });
  }
  const parsed = firmwareSchema.safeParse(manifest);
  if (!parsed.success) throw new FirmwareError(messages.flash.invalid);
  const firmware = parsed.data;
  if (firmware.version !== expectedVersion) throw new FirmwareError(messages.flash.versionChanged);
  const fileArray = firmware.parts.map(({ address, data }) => ({
    address,
    data: Uint8Array.from(atob(data), byte => byte.charCodeAt(0)),
  }));
  const totalBytes = fileArray.reduce((sum, part) => sum + part.data.length, 0);
  const { usbVendorId, usbProductId } = port.getInfo();
  const nativeSerial = usbVendorId === ESPRESSIF_VID && usbProductId === USB_JTAG_SERIAL_PID;
  const transport = new Transport(port);
  const loader = new ESPLoader({ transport, baudrate: nativeSerial ? 115200 : 460800 });

  update({ phase: "connecting" });
  try {
    try {
      await loader.main(nativeSerial ? "no_reset" : "default_reset");
    } catch (error) {
      const hint = nativeSerial ? messages.flash.nativeConnectFailed : messages.flash.connectFailed;
      throw new FirmwareError(hint, { cause: error });
    }
    const isTarget = !loader.secureDownloadMode && loader.chip.CHIP_NAME === "ESP32-S3" &&
      (await loader.detectFlashSize()) === firmware.flash_size &&
      (await loader.chip.getChipFeatures(loader)).some(feature => feature.startsWith("Embedded PSRAM 8MB"));
    if (!isTarget) {
      await restartBoard(transport);
      throw new FirmwareError(messages.flash.wrongBoard);
    }
    if (eraseAll && !loader.IS_STUB) throw new FirmwareError(messages.flash.eraseFailed);
    update(eraseAll ? { phase: "erasing" } : { phase: "writing", percent: 0 });
    await loader.writeFlash({
      fileArray,
      flashSize: firmware.flash_size,
      flashMode: firmware.flash_mode,
      flashFreq: firmware.flash_freq,
      eraseAll,
      compress: true,
      calculateMD5Hash: data => bytesToHex(md5(data)),
      reportProgress(fileIndex, written, total) {
        if (fileIndex === fileArray.length - 1 && written === total) {
          update({ phase: "verifying" });
          return;
        }
        let flashed = 0;
        for (const [index, part] of fileArray.entries()) {
          if (index > fileIndex) break;
          flashed += part.data.length * (index === fileIndex ? written / total : 1);
        }
        update({ phase: "writing", percent: Math.floor(100 * flashed / totalBytes) });
      },
    });
    await restartBoard(transport);
  } finally {
    if (port.readable || port.writable) await transport.disconnect();
  }
}
