import { language } from "./i18n";

const storageUnits = [[1e9, "GB"], [1e6, "MB"], [1e3, "KB"]] as const;
const storageNumber = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });

export function formatDuration(duration: number): string {
  const seconds = Math.floor(duration);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatStorage(bytes: number): string {
  const [scale, unit] = storageUnits.find(([threshold]) => bytes >= threshold) ?? [1, "B"];
  return `${storageNumber.format(bytes / scale)} ${unit}`;
}
