import { connect, control, readAudio } from "./api";
import type { AudioStatus, ConnectionKind } from "./api";
import { messages } from "./i18n";
import { SAMPLE_RATE, decodeFile, waveformPeaks } from "./pcm";
import { play, prepare } from "./upload";
import type { PreparedAudio } from "./upload";

export type Track = { id: number; file: File; duration: number | undefined };

type PlayerState = {
  entered: boolean;
  connection: "offline" | "connecting" | "online";
  connectionKind: ConnectionKind | undefined;
  deviceName: string;
  firmwareVersion: string | undefined;
  sampleRate: number;
  tracks: Track[];
  currentId: number | undefined;
  peaks: Uint8Array | undefined;
  status: AudioStatus | undefined;
  phase: "idle" | "preloading" | "ready" | "playing" | "paused" | "done";
  controlling: boolean;
  preload: number;
  loop: boolean;
  error: string;
};

let state: PlayerState = {
  entered: false, connection: "offline", connectionKind: undefined, deviceName: "", sampleRate: SAMPLE_RATE,
  firmwareVersion: undefined,
  tracks: [], currentId: undefined, peaks: undefined, status: undefined,
  phase: "idle", controlling: false, preload: 3, loop: false, error: "",
};
const listeners = new Set<() => void>();
let nextId = 0;
let connectionEpoch = 0;
let job: AbortController | undefined;
let prepared: { id: number; pcm: ArrayBuffer; transfer: PreparedAudio } | undefined;

function publish(change: Partial<PlayerState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

function resetPlayback(): void {
  prepared = undefined;
  publish({ phase: "idle", currentId: undefined, peaks: undefined, status: undefined });
}

function disconnect(): void {
  connectionEpoch++;
  job?.abort();
  job = undefined;
  publish({ connection: "offline", firmwareVersion: undefined, controlling: false });
  resetPlayback();
}

async function resetDevice(signal?: AbortSignal): Promise<void> {
  const current = await readAudio();
  signal?.throwIfAborted();
  if (["buffering", "armed", "playing", "paused"].includes(current.state)) {
    await control("stop", current.session);
    signal?.throwIfAborted();
  }
}

async function openConnection(bundledVersion: string, kind = state.connectionKind): Promise<void> {
  if (!kind || state.connection !== "offline") return;
  const epoch = ++connectionEpoch;
  publish({ connection: "connecting", connectionKind: kind, error: "" });
  try {
    const connected = await connect(kind, disconnect, bundledVersion);
    if (epoch !== connectionEpoch) return;
    publish({
      entered: true, connection: "online", deviceName: connected.name || "MicBridge",
      firmwareVersion: connected.firmwareVersion, sampleRate: connected.sampleRate,
    });
    void preloadFirst();
  } catch (error) {
    if (epoch === connectionEpoch) {
      publish({ connection: "offline", error: error instanceof Error ? error.message : String(error) });
    }
  }
}

function setDuration(id: number, duration: number): void {
  publish({ tracks: state.tracks.map(track => track.id === id ? { ...track, duration } : track) });
}

function readDuration(track: Track): void {
  const media = document.createElement("audio");
  const url = URL.createObjectURL(track.file);
  const release = (): void => {
    URL.revokeObjectURL(url);
    media.removeAttribute("src");
    media.load();
  };
  media.addEventListener("loadedmetadata", () => {
    if (Number.isFinite(media.duration)) setDuration(track.id, media.duration);
    release();
  }, { once: true });
  media.addEventListener("error", release, { once: true });
  media.preload = "metadata";
  media.src = url;
}

function addFiles(files: readonly File[]): void {
  if (files.length === 0) return;
  const added = files.map(file => ({ id: ++nextId, file, duration: undefined }));
  publish({ tracks: [...state.tracks, ...added], error: "" });
  added.forEach(readDuration);
  void preloadFirst();
}

function reorder(source: number, target: number): void {
  const from = state.tracks.findIndex(track => track.id === source);
  const to = state.tracks.findIndex(track => track.id === target);
  if (from < 0 || to < 0 || from === to) return;
  const tracks = state.tracks.slice();
  const [track] = tracks.splice(from, 1);
  if (track === undefined) throw new RangeError("Missing sortable track");
  tracks.splice(to, 0, track);
  publish({ tracks });
  if (state.phase === "ready" || state.phase === "preloading") void preloadFirst();
}

function setPreload(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < 3 || seconds > 30 || seconds === state.preload ||
      state.phase === "playing" || state.phase === "paused" || state.phase === "preloading" || state.controlling) return;
  publish({ preload: seconds });
  if (state.phase === "ready") void preloadFirst();
}

function updateProgress(status: AudioStatus): void {
  const previous = state.status;
  if (previous?.session === status.session &&
      (status.received < previous.received || status.played < previous.played)) return;
  publish({ status });
}

async function loadTrack(track: Track, signal: AbortSignal): Promise<NonNullable<typeof prepared>> {
  if (prepared?.id === track.id && prepared.transfer.prefillSeconds === state.preload) return prepared;
  const preload = state.preload;
  const sampleRate = state.sampleRate;
  prepared = undefined;
  publish({ phase: "preloading", currentId: track.id, peaks: undefined, status: undefined, error: "" });
  const pcm = await decodeFile(track.file, sampleRate);
  signal.throwIfAborted();
  setDuration(track.id, pcm.byteLength / (sampleRate * 2));
  publish({ peaks: waveformPeaks(pcm) });
  await resetDevice(signal);
  const transfer = await prepare(pcm, preload, signal, status => {
    signal.throwIfAborted();
    updateProgress(status);
  });
  signal.throwIfAborted();
  prepared = { id: track.id, pcm, transfer };
  return prepared;
}

async function run(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  job = controller;
  try {
    await work(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) {
      resetPlayback();
      publish({ error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    if (job === controller) job = undefined;
  }
}

async function preloadFirst(): Promise<void> {
  const first = state.tracks[0];
  if (!first || job || state.controlling || state.connection !== "online" ||
      state.phase === "playing" || state.phase === "paused" || state.phase === "done") return;
  await run(async signal => {
    let track: Track | undefined = first;
    while (track !== undefined) {
      const loaded = await loadTrack(track, signal);
      signal.throwIfAborted();
      track = state.tracks[0];
      if (track?.id === loaded.id && state.preload === loaded.transfer.prefillSeconds) {
        publish({ phase: "ready" });
        return;
      }
    }
  });
}

async function start(): Promise<void> {
  if (job || state.controlling || state.connection !== "online" || state.tracks.length === 0) return;
  await run(async signal => {
    const played = new Set<number>();
    let track = state.tracks[0];
    while (track !== undefined) {
      const { pcm, transfer } = await loadTrack(track, signal);
      signal.throwIfAborted();
      await play(pcm, transfer, signal, status => {
        signal.throwIfAborted();
        if (state.phase === "preloading" || state.phase === "ready") publish({ phase: "playing" });
        updateProgress(status);
      });
      while (true) {
        signal.throwIfAborted();
        const status = await readAudio();
        signal.throwIfAborted();
        if (status.session !== transfer.session) throw new Error(messages.errors.sessionReplaced);
        updateProgress(status);
        if (status.state === "done") break;
        if (status.state === "failed") throw new Error(status.error || messages.errors.playbackFailed);
        await new Promise<void>(resolve => setTimeout(resolve, 250));
      }
      played.add(track.id);
      prepared = undefined;
      track = state.tracks.find(item => !played.has(item.id));
      if (track === undefined && state.loop) {
        played.clear();
        track = state.tracks[0];
      }
    }
    publish({ phase: "done", currentId: undefined, peaks: undefined, status: undefined });
  });
}

async function togglePlayback(): Promise<void> {
  if (state.connection !== "online" || state.controlling) return;
  if (state.phase !== "playing" && state.phase !== "paused") {
    await start();
    return;
  }
  if (!prepared || !job) return;
  const { signal } = job;
  const action = state.phase === "paused" ? "resume" : "pause";
  publish({ controlling: true, error: "" });
  try {
    const status = await control(action, prepared.transfer.session);
    if (signal.aborted) return;
    if (state.phase === "playing" || state.phase === "paused") {
      publish({ phase: action === "pause" ? "paused" : "playing" });
      updateProgress(status);
    }
  } catch (error) {
    if (!signal.aborted) publish({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    if (!signal.aborted) publish({ controlling: false });
  }
}

async function stop(): Promise<void> {
  if (state.connection !== "online" || state.controlling) return;
  const epoch = connectionEpoch;
  job?.abort();
  job = undefined;
  publish({ controlling: true, error: "" });
  try {
    await resetDevice();
    if (epoch === connectionEpoch) resetPlayback();
  } catch (error) {
    if (epoch === connectionEpoch) {
      resetPlayback();
      publish({ error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    if (epoch === connectionEpoch) publish({ controlling: false });
  }
}

async function removeTracks(id?: number): Promise<void> {
  if (state.controlling || state.tracks.length === 0) return;
  const tracks = id === undefined ? [] : state.tracks.filter(track => track.id !== id);
  if (tracks.length === state.tracks.length) return;
  const stopsPlayback = id === undefined || id === state.currentId;
  publish({ tracks });
  if (stopsPlayback && state.connection === "online") {
    await stop();
    if (state.error === "") await preloadFirst();
  }
}

export const player = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  snapshot: () => state,
  connect: openConnection,
  addFiles,
  removeTracks,
  reorder,
  setPreload,
  setLoop: (loop: boolean) => publish({ loop }),
  togglePlayback,
  stop,
};
