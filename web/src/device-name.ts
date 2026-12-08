export const deviceNamePrefix = "MicBridge-";
export const deviceSuffixMax = 16;
const serialLength = 12;

export type DeviceName = { readonly serial: string; readonly suffix: string };

export function validDeviceSuffix(value: string): boolean {
  return value.length <= deviceSuffixMax && /^[A-Za-z0-9_-]+$/.test(value);
}

export function decodeDeviceName(data: DataView | undefined): DeviceName | undefined {
  if (!data) return undefined;
  const text = new TextDecoder().decode(data);
  const serial = text.slice(0, serialLength);
  const suffix = text.slice(serialLength);
  if (/^[0-9A-F]{12}$/.test(serial) && validDeviceSuffix(suffix)) return { serial, suffix };
}
