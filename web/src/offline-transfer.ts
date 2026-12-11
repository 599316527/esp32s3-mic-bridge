import { messages } from "./i18n";
import { decodeFile } from "./pcm";
import type { AudioFormat } from "./pcm";
import { LocalizedError } from "./ui-error";

const sectorBytes = 4096;
const headerBytes = 256;
export const overwriteFirmwareVersion = "0.2.13";

export type StorageStatus = {
  readonly capacity: number;
  readonly used: number;
  readonly received: number;
  readonly total: number;
  readonly result: number;
};

export type OfflineDevice = {
  read: () => Promise<StorageStatus>;
  readSegments: (sector: number) => Promise<DataView | undefined>;
  command: (opcode: 1 | 2 | 3 | 5, format?: AudioFormat, bytes?: number) => Promise<StorageStatus>;
  append: (data: Uint8Array<ArrayBuffer>, bytes: number, update: (bytes: number) => void) => Promise<void>;
};

export async function readStorageSegments(device: OfflineDevice, used: number): Promise<number[]> {
  const segments: number[] = [];
  let offset = 0;
  while (offset < used) {
    const page = await device.readSegments(offset / sectorBytes);
    if (!page && offset === 0) return [used];
    if (!page?.byteLength || page.byteLength % 4) throw new LocalizedError(messages.deviceDownload.spaceFailed);
    for (let index = 0; index < page.byteLength; index += 4) {
      const size = page.getUint32(index, true);
      if (!size || size % sectorBytes || size > used - offset) throw new LocalizedError(messages.deviceDownload.spaceFailed);
      segments.push(size);
      offset += size;
    }
  }
  return segments;
}

export function decodeStorage(value: DataView | undefined): StorageStatus {
  if (value?.byteLength !== 20) throw new LocalizedError(messages.deviceDownload.unavailable);
  const capacity = value.getUint32(0, true);
  const used = value.getUint32(4, true);
  const received = value.getUint32(8, true);
  const total = value.getUint32(12, true);
  const result = value.getUint32(16, true);
  if (!capacity || capacity % sectorBytes || used % sectorBytes || used > capacity ||
      total > capacity - used || received > total || result > 3) {
    throw new LocalizedError(messages.deviceDownload.failed);
  }
  return { capacity, used, received, total, result };
}

export function fitAudio(bytes: number, available: number, format: AudioFormat) {
  const frame = format.channels * 2;
  const payload = Math.max(0, Math.floor(Math.min(bytes, available - headerBytes) / frame) * frame);
  return { payload, allocated: payload ? Math.ceil((payload + headerBytes) / sectorBytes) * sectorBytes : 0 };
}

export async function downloadAudio(device: OfflineDevice, files: readonly File[], format: AudioFormat,
  update: (state: StorageStatus, writing: number, completed: number) => void, overwrite = false): Promise<void> {
  let status = await device.read();
  let completed = 0;
  for (const file of files) {
    const replace = overwrite && completed === 0;
    const used = replace ? 0 : status.used;
    const available = status.capacity - used;
    const limit = fitAudio(Infinity, available, format).payload;
    if (!limit) break;
    const audio = await decodeFile(file, format, limit);
    const { payload, allocated } = fitAudio(audio.byteLength, available, format);
    if (!payload) break;
    const started = await device.command(replace ? 5 : 1, format, payload);
    if (started.result === 2) throw new LocalizedError(messages.deviceDownload.busy);
    if (started.result !== 0 || started.total !== payload) throw new LocalizedError(messages.deviceDownload.failed);
    try {
      if (started.used !== used) throw new LocalizedError(messages.deviceDownload.failed);
      update(started, 0, completed);
      await device.append(new Uint8Array(audio), payload,
        bytes => update(started, bytes ? Math.min(allocated, headerBytes + bytes) : 0, completed));
      const committed = await device.command(2);
      if (committed.result !== 0 || committed.used !== used + allocated || committed.total !== 0) {
        throw new LocalizedError(messages.deviceDownload.failed);
      }
      status = committed;
      update(status, 0, ++completed);
    } catch (error) {
      try { await device.command(3); } catch (abortError) { console.warn(abortError); }
      throw error;
    }
  }
  if (!completed) throw new LocalizedError(messages.deviceDownload.full);
}
