import { messages } from "./i18n";
import { encodeOfflineOpus, opusHeaderBytes, opusPacketBytes } from "./offline-opus";
import { decodeFile } from "./pcm";
import type { AudioFormat } from "./pcm";
import { LocalizedError } from "./ui-error";

const sectorBytes = 4096;
const headerBytes = 256;
const maxNameBytes = 64;
const nameEncoder = new TextEncoder();
const nameDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
export const compressionFirmwareVersion = "0.2.14";
export const fileNameFirmwareVersion = "0.2.15";
export const deleteFirmwareVersion = "0.2.16";
export const offlineOpusFlag = 0x80000000;

export type StorageSegment = {
  offset: number; bytes: number; duration?: number; name?: string; format?: AudioFormat; compressed?: boolean;
};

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
  command: (opcode: 1 | 2 | 3 | 5, format?: AudioFormat, bytes?: number, compressed?: boolean,
    name?: Uint8Array) => Promise<StorageStatus>;
  delete: (offset: number, revision: number) => Promise<StorageStatus>;
  append: (data: Uint8Array<ArrayBuffer>, bytes: number, update: (bytes: number) => void) => Promise<void>;
};

export function encodeStorageName(name: string): Uint8Array {
  const encoded = nameEncoder.encode(name);
  if (encoded.byteLength <= maxNameBytes) return encoded;
  const dot = name.lastIndexOf(".");
  let suffix = dot > 0 ? `…${name.slice(dot)}` : "…";
  let budget = maxNameBytes - nameEncoder.encode(suffix).byteLength;
  if (budget < 0) {
    suffix = "…";
    budget = maxNameBytes - nameEncoder.encode(suffix).byteLength;
  }
  let prefix = "";
  for (const character of name) {
    budget -= nameEncoder.encode(character).byteLength;
    if (budget < 0) break;
    prefix += character;
  }
  return nameEncoder.encode(prefix + suffix);
}

export async function readStorageSegments(device: OfflineDevice, used: number,
  metadata: "sizes" | "durations" | "names" | "formats") {
  const segments: StorageSegment[] = [];
  const withFormat = metadata === "formats";
  const withNames = metadata === "names" || withFormat;
  const withDuration = metadata !== "sizes";
  const flags = withFormat ? 0xc000 : withNames ? 0x4000 : withDuration ? 0x8000 : 0;
  const fixedBytes = withFormat ? 13 : withNames ? 9 : withDuration ? 8 : 4;
  const pageHeader = withFormat ? 4 : 0;
  let offset = 0;
  let revision: number | undefined;
  while (offset < used) {
    const page = await device.readSegments(offset / sectorBytes | flags);
    if (!page && offset === 0 && !withFormat) return { segments: [{ bytes: used, offset: 0 }], revision };
    if (!page || page.byteLength < pageHeader + fixedBytes) throw new LocalizedError(messages.deviceDownload.spaceFailed);
    if (withFormat) {
      const current = page.getUint32(0, true);
      if (revision !== undefined && revision !== current) throw new LocalizedError(messages.deviceDownload.spaceFailed);
      revision = current;
    }
    for (let index = pageHeader; index < page.byteLength;) {
      if (page.byteLength - index < fixedBytes) throw new LocalizedError(messages.deviceDownload.spaceFailed);
      const bytes = page.getUint32(index, true);
      if (!bytes || bytes % sectorBytes || bytes > used - offset) throw new LocalizedError(messages.deviceDownload.spaceFailed);
      const segment: StorageSegment = { bytes, offset };
      if (withDuration) segment.duration = page.getUint32(index + 4, true) / 1000;
      if (withFormat) {
        const format = page.getUint32(index + 8, true);
        const channels = (format & ~offlineOpusFlag) >>> 16;
        const sampleRate = format & 0xffff;
        if ((channels !== 1 && channels !== 2) || !sampleRate) throw new LocalizedError(messages.deviceDownload.spaceFailed);
        segment.format = { sampleRate, channels };
        segment.compressed = !!(format & offlineOpusFlag);
      }
      const length = withNames ? page.getUint8(index + fixedBytes - 1) : 0;
      index += fixedBytes;
      if (length > maxNameBytes || length > page.byteLength - index) {
        throw new LocalizedError(messages.deviceDownload.spaceFailed);
      }
      if (length) {
        segment.name = nameDecoder.decode(new Uint8Array(page.buffer, page.byteOffset + index, length));
      }
      index += length;
      segments.push(segment);
      offset += bytes;
    }
  }
  return { segments, revision };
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

export type DownloadFile = { file: File; format: AudioFormat; compressed: boolean; storeNames: boolean };

export async function downloadAudio(device: OfflineDevice, files: readonly DownloadFile[],
  update: (writing: number, segment?: StorageSegment) => void): Promise<void> {
  let status = await device.read();
  let completed = 0;
  for (const { file, format, compressed, storeNames } of files) {
    const used = status.used;
    const available = status.capacity - used;
    const limit = fitAudio(Infinity, available, format, compressed).payload;
    if (!limit) break;
    const audio = compressed ? await encodeOfflineOpus(file, format.channels, limit) :
      new Uint8Array(await decodeFile(file, format, limit));
    const { payload, allocated } = fitAudio(audio.byteLength, available, format, compressed);
    if (!payload) break;
    const name = storeNames ? encodeStorageName(file.name) : undefined;
    const started = await device.command(1, format, payload, compressed, name);
    if (started.result === 2) throw new LocalizedError(messages.deviceDownload.busy);
    if (started.result !== 0 || started.total !== payload) throw new LocalizedError(messages.deviceDownload.failed);
    try {
      if (started.used !== used) throw new LocalizedError(messages.deviceDownload.failed);
      update(0);
      await device.append(audio, payload,
        bytes => update(bytes ? Math.min(allocated, headerBytes + bytes) : 0));
      const committed = await device.command(2);
      if (committed.result !== 0 || committed.used !== used + allocated || committed.total !== 0) {
        throw new LocalizedError(messages.deviceDownload.failed);
      }
      status = committed;
      const duration = compressed ? new DataView(audio.buffer, audio.byteOffset).getUint32(4, true) / 48000 :
        payload / (format.sampleRate * format.channels * 2);
      ++completed;
      update(0, { offset: used, bytes: allocated, duration, format, compressed,
        ...(name?.length ? { name: nameDecoder.decode(name) } : {}) });
    } catch (error) {
      try { await device.command(3); } catch (abortError) { console.warn(abortError); }
      throw error;
    }
  }
  if (!completed) throw new LocalizedError(messages.deviceDownload.full);
}
