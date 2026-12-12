import type { AudioConnection, AudioStatus } from "./api";
import { messages } from "./i18n";
import { streamOpus, streamOpusFirmwareVersion, supportsStreamOpus } from "./offline-opus";
import { openPCMFile } from "./pcm";
import type { AudioFormat, PCMSource } from "./pcm";
import { LocalizedError, localizedMessage } from "./ui-error";
import { continuePreloading, play, prepare, stopDevice } from "./upload";
import type { UploadAudio } from "./upload";

export type TrackProgress = {
  readonly played: number;
  readonly received: number;
  readonly total: number;
  readonly underrun: boolean;
};

export type TrackState = {
  readonly phase: "preloading" | "ready" | "playing" | "paused";
  readonly waveform: Uint8Array | undefined;
  readonly progress: TrackProgress | undefined;
};

type Participant = {
  readonly id: string;
  readonly link: AudioConnection;
  readonly abort: AbortController;
  stage: "loading" | "ready" | "launching" | "streaming" | "done" | "failed" | "offline";
  startAt: number;
  totalBytes: number;
  seconds: (bytes: number) => number;
  status: AudioStatus | undefined;
  wake: (() => void) | undefined;
};

type TrackEvents = {
  readonly update: (state: TrackState) => void;
  readonly ended: () => void;
  readonly participantFailed: (id: string, message: string) => void;
  readonly failed: () => void;
};

export function createTrackAudio(file: File) {
  const audioByFormat = new Map<string, Promise<PCMSource>>();
  const encoding = new AbortController();
  const audio = {
    file,
    get(format: AudioFormat) {
      const key = `${format.sampleRate}:${format.channels}`;
      let source = audioByFormat.get(key);
      if (!source) {
        source = openPCMFile(file, format, encoding.signal);
        audioByFormat.set(key, source);
      }
      return source;
    },
    async preload(format: AudioFormat) {
      const source = await audio.get(format);
      await source.read(0, Math.min(source.byteLength, format.sampleRate * format.channels * 2 * 3), encoding.signal);
    },
    close() { encoding.abort(); audioByFormat.clear(); },
  };
  return audio;
}

export function createTrackStream(audio: ReturnType<typeof createTrackAudio>, autoplay: boolean, compress: boolean, events: TrackEvents) {
  const participants = new Map<string, Participant>();
  let waveform: Uint8Array | undefined;
  let duration = 0;
  let progress: TrackProgress | undefined;
  let requested = autoplay;
  let paused = false;
  let controlling = false;
  let closed = false;
  let startAt = 0;

  const active = () => [...participants.values()].filter(unit => unit.stage !== "offline" && unit.stage !== "failed");
  const ready = () => active().every(unit => unit.stage !== "loading");
  const wantsLaunch = () => requested && !paused && !controlling && ready();
  const canLaunch = () => wantsLaunch() && active().every(unit => unit.stage !== "ready");

  function cancel(unit: Participant): void {
    unit.abort.abort();
    unit.wake?.();
  }

  function refresh(): void {
    if (closed) return;
    const connected = active();
    if (connected.length && duration) {
      const position = (unit: Participant, count: number | undefined) =>
        unit.stage === "done" ? duration :
          Math.min(duration, unit.startAt + unit.seconds(count ?? 0));
      progress = {
        total: duration,
        played: Math.min(...connected.map(unit => position(unit, unit.status?.played))),
        received: Math.min(...connected.map(unit => position(unit, unit.status?.received))),
        underrun: connected.some(unit => unit.status?.state === "buffering" && unit.status.underruns > 0),
      };
    }
    if (canLaunch()) connected.forEach(unit => unit.wake?.());
    if (connected.length === 0 && [...participants.values()].some(unit => unit.stage === "failed")) {
      events.failed();
      return;
    }
    if (requested && !paused && !controlling && connected.length && connected.every(unit => unit.stage === "done")) {
      events.ended();
      return;
    }
    const playing = requested && connected.some(unit => unit.stage === "streaming" || unit.stage === "done");
    const phase = paused ? "paused" : playing ? "playing" : requested || !connected.length || !ready() ? "preloading" : "ready";
    events.update({ phase, waveform: waveform?.slice(), progress });
  }

  async function feed(unit: Participant, previous?: Participant): Promise<void> {
    const { link, abort: { signal } } = unit;
    const update = (status: AudioStatus): void => {
      signal.throwIfAborted();
      if (unit.status?.session === status.session &&
          (status.received < unit.status.received || status.played < unit.status.played)) return;
      unit.status = status;
      refresh();
    };
    try {
      if (compress && !supportsStreamOpus(link.firmwareVersion)) {
        throw new LocalizedError(messages.deviceDownload.compressionFirmware(streamOpusFirmwareVersion));
      }
      const rate = compress ? 48000 : link.sampleRate;
      const channels = link.channels;
      const frameBytes = channels * 2;
      const bytesPerSecond = rate * frameBytes;
      const pcm = await audio.get({ sampleRate: rate, channels });
      signal.throwIfAborted();
      if (!waveform) {
        waveform = pcm.waveform;
        duration = pcm.byteLength / bytesPerSecond;
      }
      const retained = await stopDevice(link, signal);
      signal.throwIfAborted();
      if (previous?.status?.session === retained.session && retained.total === previous.totalBytes) {
        unit.startAt = Math.max(unit.startAt, previous.startAt + previous.seconds(retained.played));
      }
      const offset = Math.min(pcm.byteLength, Math.floor(unit.startAt * rate) * frameBytes);
      unit.startAt = offset / bytesPerSecond;
      if (offset === pcm.byteLength) {
        unit.stage = "done";
        refresh();
        return;
      }
      let source: UploadAudio = pcm;
      let sourceOffset = offset;
      if (compress) {
        const opus = await streamOpus(pcm, channels, signal, offset);
        signal.throwIfAborted();
        source = opus;
        sourceOffset = 0;
        unit.seconds = opus.seconds;
      } else {
        unit.seconds = bytes => bytes / bytesPerSecond;
      }
      unit.totalBytes = source.byteLength - sourceOffset;
      const prefill = link.supportsChannels ? 1 : link.supportsSampleRate ? 2 : 3;
      let transfer = await prepare(link, source, prefill, signal, update, sourceOffset);
      signal.throwIfAborted();
      unit.stage = "ready";
      refresh();
      if (!wantsLaunch()) {
        transfer = await continuePreloading(link, source, transfer, signal, update, () => !wantsLaunch());
      }
      signal.throwIfAborted();
      unit.stage = "launching";
      refresh();
      while (!canLaunch()) {
        signal.throwIfAborted();
        await new Promise<void>(resolve => { unit.wake = resolve; });
        unit.wake = undefined;
      }
      signal.throwIfAborted();
      unit.stage = "streaming";
      const stream = play(link, source, transfer, signal, update);
      refresh();
      await stream;
      signal.throwIfAborted();
      unit.stage = "done";
      refresh();
    } catch (error) {
      if (signal.aborted) return;
      unit.stage = "failed";
      events.participantFailed(unit.id, localizedMessage(error, messages.errors.playbackFailed));
      void stopDevice(link).catch(cause => console.warn(cause));
      refresh();
    }
  }

  return {
    started: () => requested,
    sync(links: ReadonlyMap<string, AudioConnection | undefined>) {
      if (closed) return;
      for (const [id, unit] of participants) {
        if (links.get(id)) continue;
        if (unit.stage !== "offline") cancel(unit);
        if (links.has(id)) unit.stage = "offline";
        else participants.delete(id);
      }
      const position = requested ? progress?.played ?? startAt : startAt;
      for (const [id, link] of links) {
        const previous = participants.get(id);
        if (!link || (previous?.link === link && previous.stage !== "offline")) continue;
        const unit: Participant = {
          id, link, stage: "loading", startAt: position, totalBytes: 0, seconds: () => 0, status: undefined,
          abort: new AbortController(), wake: undefined,
        };
        participants.set(id, unit);
        void feed(unit, previous);
      }
      refresh();
    },
    seek(seconds: number) {
      startAt = Math.max(0, Math.min(duration, seconds));
      const links = new Map([...participants].map(([id, unit]) =>
        [id, unit.stage === "offline" ? undefined : unit.link] as const));
      participants.forEach(cancel);
      participants.clear();
      progress = { played: startAt, received: startAt, total: duration, underrun: false };
      this.sync(links);
    },
    start() {
      requested = true;
      refresh();
    },
    async pausePlayback(pause: boolean) {
      paused = pause;
      controlling = true;
      try {
        await Promise.all(active().filter(unit => unit.stage === "streaming").map(async unit => {
          const status = unit.status;
          if (!status || status.state === "done") return;
          try {
            await unit.link.control(pause ? "pause" : "resume", status.session);
          } catch (error) {
            if (unit.abort.signal.aborted || unit.stage === "done") return;
            const current = await unit.link.readAudio().catch(() => undefined);
            if (unit.abort.signal.aborted || current?.state === "done" && current.session === status.session) return;
            cancel(unit);
            unit.stage = "failed";
            events.participantFailed(unit.id, localizedMessage(error, messages.errors.commandFailed));
            void stopDevice(unit.link).catch(cause => console.warn(cause));
          }
        }));
      } finally {
        controlling = false;
        refresh();
      }
    },
    close() {
      closed = true;
      audio.close();
      participants.forEach(cancel);
    },
  };
}
