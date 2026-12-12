import { z } from "zod";

export const firmwareVersionSchema = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
const firmwareVersionsSchema = z.object({
  version: firmwareVersionSchema,
  sticks3: z.object({ version: firmwareVersionSchema }).optional(),
  pico: z.object({ version: firmwareVersionSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
});
export type FirmwareVersions = z.infer<typeof firmwareVersionsSchema>;
export type SerialFirmwareBoard = "esp32" | "sticks3";
export const picoBootDevice = { vendorId: 0x2e8a, productId: 0x0003 };

export async function readBundledFirmwareVersions(signal: AbortSignal): Promise<FirmwareVersions> {
  const response = await fetch("/firmware-version.json", { cache: "no-cache", signal });
  if (!response.ok) throw new Error(`Firmware version request failed: HTTP ${response.status}`);
  return firmwareVersionsSchema.parse(await response.json());
}

export function decodeFirmwareVersion(value: DataView): string {
  return firmwareVersionSchema.parse(new TextDecoder().decode(value));
}
