import { messages } from "./i18n";
import { LocalizedError } from "./ui-error";

export const SAMPLE_RATE = 16000;
const WAVEFORM_PEAK_COUNT = 512;

export class AudioFileError extends LocalizedError {
  constructor(readonly reason: "empty" | "too-long" | "channels", message: string) {
    super(message);
    this.name = "AudioFileError";
  }
}

export function encodeMono(channels: readonly Float32Array[]): ArrayBuffer {
  const first = channels[0];
  if (first === undefined || first.length === 0) {
    throw new AudioFileError("empty", messages.errors.audioEmpty);
  }
  if (first.length * 2 > 0x7fffffff) {
    throw new AudioFileError("too-long", messages.errors.audioTooLong);
  }
  if (channels.some(channel => channel.length !== first.length)) {
    throw new AudioFileError("channels", messages.errors.channelLengths);
  }
  const output = new ArrayBuffer(first.length * 2);
  const samples = new DataView(output);
  for (let i = 0; i < first.length; ++i) {
    let sum = 0;
    for (const channel of channels) {
      const sample = channel[i];
      if (sample === undefined || !Number.isFinite(sample)) {
        throw new AudioFileError("channels", messages.errors.invalidSample);
      }
      sum += sample;
    }
    const value = Math.max(-32768, Math.min(32767, Math.round(sum / channels.length * 32768)));
    samples.setInt16(i * 2, value, true);
  }
  return output;
}

export function waveformPeaks(samples: ArrayBuffer): Uint8Array {
  const sampleCount = samples.byteLength / 2;
  const pcm = new DataView(samples);
  const peaks = new Uint8Array(WAVEFORM_PEAK_COUNT);
  let maximum = 0;
  for (let bar = 0; bar < peaks.length; ++bar) {
    const start = Math.floor(bar * sampleCount / peaks.length);
    const end = Math.min(sampleCount, Math.max(start + 1, Math.floor((bar + 1) * sampleCount / peaks.length)));
    let peak = 0;
    for (let sample = start; sample < end; ++sample) {
      peak = Math.max(peak, Math.abs(pcm.getInt16(sample * 2, true)));
    }
    const value = Math.round(peak / 32768 * 255);
    peaks[bar] = value;
    maximum = Math.max(maximum, value);
  }
  if (maximum > 0) {
    peaks.forEach((peak, bar) => { peaks[bar] = Math.round(peak / maximum * 255); });
  }
  return peaks;
}

export async function decodeFile(file: File, sampleRate: number): Promise<ArrayBuffer> {
  const context = new OfflineAudioContext(1, 1, sampleRate);
  let audio: AudioBuffer;
  try {
    audio = await context.decodeAudioData(await file.arrayBuffer());
  } catch (error) {
    throw new LocalizedError(messages.errors.audioDecodeFailed, { cause: error });
  }
  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
  return encodeMono(channels);
}
