import { messages } from "./i18n";
import { encodeOfflineOpus, opusHeaderBytes, opusPacketBytes } from "./offline-opus";
import { decodeFile } from "./pcm";
import type { AudioFormat } from "./pcm";
import { LocalizedError } from "./ui-error";

const sectorBytes = 4096;
const headerBytes = 256;
export const overwriteFirmwareVersion = "0.2.13";
export const compressionFirmwareVersion = "0.2.14";
export const offlineOpusFlag = 0x80000000;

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
  command: (opcode: 1 | 2 | 3 | 5, format?: AudioFormat, bytes?: number, compressed?: boolean) => Promise<StorageStatus>;
  append: (data: Uint8Array<ArrayBuffer>, bytes: number, update: (bytes: number) => void) => Promise<void>;
};

export async function readStorageSegments(device: OfflineDevice, used: number, durations = false) {
  const segments: number[] = [];
  const stride = durations ? 8 : 4;
  let offset = 0;
  let duration = 0;
  while (offset < used) {
    const sector = offset / sectorBytes;
    const page = await device.readSegments(durations ? sector | 0x8000 : sector);
    if (!page && offset === 0) return { segments: [used], duration: undefined };
    if (!page?.byteLength || page.byteLength % stride) throw new LocalizedError(messages.deviceDownload.spaceFailed);
    for (let index = 0; index < page.byteLength; index += stride) {
      const size = page.getUint32(index, true);
      if (!size || size % sectorBytes || size > used - offset) throw new LocalizedError(messages.deviceDownload.spaceFailed);
      segments.push(size);
      if (durations) duration += page.getUint32(index + 4, true) / 1000;
      offset += size;
    }
  }
  return { segments, duration: durations ? duration : undefined };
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

export function fitAudio(bytes: number, available: number, format: AudioFormat, compressed = false) {
  const frame = compressed ? opusPacketBytes(format.channels) : format.channels * 2;
  const header = compressed ? opusHeaderBytes : 0;
  const frames = Math.floor((Math.min(bytes, available - headerBytes) - header) / frame);
  const payload = frames > 0 ? header + frames * frame : 0;
  return { payload, allocated: payload ? Math.ceil((payload + headerBytes) / sectorBytes) * sectorBytes : 0 };
}

export async function downloadAudio(device: OfflineDevice, files: readonly File[], format: AudioFormat,
  update: (state: StorageStatus, writing: number, completed: number, duration: number) => void, overwrite = false,
  compressed = false): Promise<void> {
  let status = await device.read();
  let completed = 0;
  let duration = 0;
  for (const file of files) {
    const replace = overwrite && completed === 0;
    const used = replace ? 0 : status.used;
    const available = status.capacity - used;
    const limit = fitAudio(Infinity, available, format, compressed).payload;
    if (!limit) break;
    const audio = compressed ? await encodeOfflineOpus(file, format.channels, limit) :
      new Uint8Array(await decodeFile(file, format, limit));
    const { payload, allocated } = fitAudio(audio.byteLength, available, format, compressed);
    if (!payload) break;
    const started = await device.command(replace ? 5 : 1, format, payload, compressed);
    if (started.result === 2) throw new LocalizedError(messages.deviceDownload.busy);
    if (started.result !== 0 || started.total !== payload) throw new LocalizedError(messages.deviceDownload.failed);
    try {
      if (started.used !== used) throw new LocalizedError(messages.deviceDownload.failed);
      update(started, 0, completed, duration);
      await device.append(audio, payload,
        bytes => update(started, bytes ? Math.min(allocated, headerBytes + bytes) : 0, completed, duration));
      const committed = await device.command(2);
      if (committed.result !== 0 || committed.used !== used + allocated || committed.total !== 0) {
        throw new LocalizedError(messages.deviceDownload.failed);
      }
      status = committed;
      duration += compressed ? new DataView(audio.buffer, audio.byteOffset).getUint32(4, true) / 48000 :
        payload / (format.sampleRate * format.channels * 2);
      update(status, 0, ++completed, duration);
    } catch (error) {
      try { await device.command(3); } catch (abortError) { console.warn(abortError); }
      throw error;
    }
  }
  if (!completed) throw new LocalizedError(messages.deviceDownload.full);
}
