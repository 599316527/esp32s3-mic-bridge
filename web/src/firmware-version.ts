import { z } from "zod";

export const firmwareVersionSchema = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);

export async function readBundledFirmwareVersion(signal: AbortSignal): Promise<string> {
  const response = await fetch("/firmware-version.json", { cache: "no-cache", signal });
  if (!response.ok) throw new Error(`Firmware version request failed: HTTP ${response.status}`);
  return z.object({ version: firmwareVersionSchema }).parse(await response.json()).version;
}

export function decodeFirmwareVersion(value: DataView): string {
  return firmwareVersionSchema.parse(new TextDecoder().decode(value));
}
