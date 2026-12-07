import { connect, control, readAudio } from "./api";
import type { AudioStatus, ConnectionKind } from "./api";
import { messages } from "./i18n";
import { notifyStreamDisconnected } from "./notifications";
import { SAMPLE_RATE, decodeFile, waveformLevels } from "./pcm";
import { readPlaylist, writePlaylist } from "./playlist-storage";
import type { SavedTrack } from "./playlist-storage";
import { readPreferences, savePreferences } from "./preferences";
import type { Preferences } from "./preferences";
import { localizedMessage } from "./ui-error";
import { continuePreloading, play, prepare } from "./upload";
import type { PreparedAudio } from "./upload";

export type Track = SavedTrack & { duration: number | undefined };

type PlayerState = Preferences & {
  entered: boolean;
  connection: "offline" | "connecting" | "online";
  connectionKind: ConnectionKind | undefined;
  deviceName: string;
  firmwareVersion: string | undefined;
  sampleRate: number;
  tracks: Track[];
  currentId: string | undefined;
  waveform: Uint8Array | undefined;
  status: AudioStatus | undefined;
  phase: "idle" | "preloading" | "ready" | "playing" | "paused" | "done";
  controlling: boolean;
  error: string;
  storageError: string;
  storedBytes: number | undefined;
};

type PlaylistRun = { played: Set<string>; trackId: string; offset: number; paused: boolean };

let state: PlayerState = {
  entered: false, connection: "offline", connectionKind: undefined, deviceName: "", sampleRate: SAMPLE_RATE,
  firmwareVersion: undefined,
  tracks: [], currentId: undefined, waveform: undefined, status: undefined,
  phase: "idle", controlling: false, error: "", storageError: "", storedBytes: undefined, ...readPreferences(),
};
const listeners = new Set<() => void>();
let playlistRestoration: Promise<void> | undefined;
let connectionEpoch = 0;
let job: AbortController | undefined;
let decoded: { id: string; pcm: ArrayBuffer; sampleRate: number } | undefined;
let prepared: { id: string; pcm: ArrayBuffer; transfer: PreparedAudio } | undefined;
let playlistRun: PlaylistRun | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempts = 0;
let reconnectTarget: { kind: ConnectionKind; bundledVersion: string; deviceId: string | undefined } | undefined;
const reconnectDelays = [1000, 2000, 4000, 8000] as const;

function publish(change: Partial<PlayerState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

function totalBytes(tracks: readonly SavedTrack[]): number {
  return tracks.reduce((total, track) => total + track.file.size, 0);
}

async function restorePlaylist(): Promise<void> {
  try {
    const tracks = (await readPlaylist()).map(track => ({ ...track, duration: undefined }));
    publish({ tracks, storedBytes: totalBytes(tracks) });
    tracks.forEach(readDuration);
  } catch (error) {
    console.warn(error);
    publish({ storageError: messages.playlistRestoreFailed });
  }
}

function savePlaylist(tracks: readonly Track[]): void {
  void writePlaylist(tracks).then(() => {
    publish({ storedBytes: totalBytes(tracks), storageError: "" });
  }, error => {
    console.warn(error);
    publish({ storageError: messages.playlistSaveFailed });
  });
}

function resetPlayback(): void {
  prepared = undefined;
  decoded = undefined;
  playlistRun = undefined;
  publish({ phase: "idle", currentId: undefined, waveform: undefined, status: undefined });
}

function cancelReconnect(): void {
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  reconnectAttempts = 0;
}

function scheduleReconnect(): void {
  const target = reconnectTarget;
  const delay = reconnectDelays[reconnectAttempts];
  if (!state.autoReconnect || state.connection !== "offline" || !target || delay === undefined ||
      reconnectTimer !== undefined) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    reconnectAttempts++;
    void openConnection(target.bundledVersion, target.kind, true);
  }, delay);
}

function disconnect(reason?: string): void {
  const wasOnline = state.connection === "online";
  connectionEpoch++;
  job?.abort();
  job = undefined;
  if (playlistRun) {
    if (state.currentId === playlistRun.trackId && state.status) {
      playlistRun.offset = Math.max(playlistRun.offset, state.status.played);
    }
    if (wasOnline && !playlistRun.paused) notifyStreamDisconnected(state.deviceName);
  } else {
    resetPlayback();
  }
  publish({ connection: "offline", firmwareVersion: undefined, controlling: false, error: reason ?? "" });
  scheduleReconnect();
}

async function resetDevice(signal?: AbortSignal): Promise<AudioStatus> {
  const current = await readAudio();
  signal?.throwIfAborted();
  if (["buffering", "armed", "playing", "paused"].includes(current.state)) {
    const stopped = await control("stop", current.session);
    signal?.throwIfAborted();
    return stopped;
  }
  return current;
}

async function openConnection(bundledVersion: string, kind = state.connectionKind, automatic = false): Promise<void> {
  if (!kind || state.connection !== "offline") return;
  if (!automatic) cancelReconnect();
  const epoch = ++connectionEpoch;
  publish({ connection: "connecting", connectionKind: kind, error: "" });
  try {
    const connected = await connect(kind, disconnect, bundledVersion, automatic);
    if (!state.entered) await (playlistRestoration ??= restorePlaylist());
    if (epoch !== connectionEpoch) return;
    if (playlistRun && (reconnectTarget?.deviceId !== connected.deviceId || state.sampleRate !== connected.sampleRate)) {
      resetPlayback();
    }
    reconnectTarget = { kind, bundledVersion, deviceId: connected.deviceId };
    cancelReconnect();
    publish({
      entered: true, connection: "online", deviceName: connected.name || "MicBridge",
      firmwareVersion: connected.firmwareVersion, sampleRate: connected.sampleRate,
    });
    if (playlistRun) void start(true);
    else void preloadFirst();
  } catch (error) {
    if (epoch === connectionEpoch) {
      const fallback = kind === "usb" ? messages.errors.usbConnectFailed : messages.errors.bluetoothConnectFailed;
      publish({ connection: "offline", error: localizedMessage(error, fallback) });
      if (automatic) scheduleReconnect();
    }
  }
}

function setDuration(id: string, duration: number): void {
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
  const added = files.map(file => ({ id: crypto.randomUUID(), file, duration: undefined }));
  const tracks = [...state.tracks, ...added];
  publish({ tracks, error: "" });
  savePlaylist(tracks);
  added.forEach(readDuration);
  void preloadFirst();
}

function reorder(source: string, target: string): void {
  const from = state.tracks.findIndex(track => track.id === source);
  const to = state.tracks.findIndex(track => track.id === target);
  if (from < 0 || to < 0 || from === to) return;
  const tracks = state.tracks.slice();
  const [track] = tracks.splice(from, 1);
  if (track === undefined) throw new RangeError("Missing sortable track");
  tracks.splice(to, 0, track);
  publish({ tracks });
  savePlaylist(tracks);
  if (state.phase === "ready" || state.phase === "preloading") void preloadFirst();
}

function updateProgress(status: AudioStatus, sourceOffset: number): void {
  const progress = {
    ...status, total: status.total + sourceOffset,
    received: status.received + sourceOffset, played: status.played + sourceOffset,
  };
  const previous = state.status;
  if (previous?.session === progress.session &&
      (progress.received < previous.received || progress.played < previous.played)) return;
  publish({ status: progress });
}

async function loadTrack(track: Track, signal: AbortSignal, sourceOffset = 0): Promise<NonNullable<typeof prepared>> {
  if (prepared?.id === track.id && prepared.transfer.sourceOffset === sourceOffset) return prepared;
  const sampleRate = state.sampleRate;
  prepared = undefined;
  publish({ phase: "preloading", currentId: track.id, waveform: undefined, status: undefined, error: "" });
  const pcm = decoded?.id === track.id && decoded.sampleRate === sampleRate
    ? decoded.pcm : await decodeFile(track.file, sampleRate);
  signal.throwIfAborted();
  decoded = { id: track.id, pcm, sampleRate };
  setDuration(track.id, pcm.byteLength / (sampleRate * 2));
  publish({ waveform: waveformLevels(pcm) });
  await resetDevice(signal);
  const transfer = await prepare(pcm, 3, signal, status => {
    signal.throwIfAborted();
    updateProgress(status, sourceOffset);
  }, sourceOffset);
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
      publish({ error: localizedMessage(error, messages.errors.playbackFailed) });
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
      if (track?.id !== loaded.id) continue;
      publish({ phase: "ready" });
      const transfer = await continuePreloading(loaded.pcm, loaded.transfer, signal, status => {
        signal.throwIfAborted();
        updateProgress(status, loaded.transfer.sourceOffset);
      }, () => !playlistRun && state.tracks[0]?.id === loaded.id);
      signal.throwIfAborted();
      prepared = { ...loaded, transfer };
      if (playlistRun) {
        await streamPlaylist(playlistRun, signal);
        return;
      }
      track = state.tracks[0];
      if (track?.id === loaded.id) return;
    }
  });
}

async function start(restoring = false): Promise<void> {
  if ((job && state.phase !== "ready") || state.controlling || state.connection !== "online") return;
  const first = state.tracks[0];
  if (!first) return;
  const active = playlistRun ?? { played: new Set<string>(), trackId: first.id, offset: 0, paused: false };
  playlistRun = active;
  if (job) {
    publish({ phase: "preloading" });
    return;
  }
  await run(async signal => {
    if (restoring) {
      publish({ phase: "preloading" });
      const previous = prepared;
      const status = await resetDevice(signal);
      if (previous?.id === active.trackId &&
          status.session === previous.transfer.session &&
          status.total === previous.pcm.byteLength - previous.transfer.sourceOffset &&
          status.played <= status.total && status.played % 2 === 0) {
        active.offset = Math.max(active.offset, previous.transfer.sourceOffset + status.played);
        updateProgress(status, previous.transfer.sourceOffset);
      }
      prepared = undefined;
      if (active.paused) {
        publish({ phase: "paused" });
        return;
      }
    }
    await streamPlaylist(active, signal);
  });
}

async function streamPlaylist(active: PlaylistRun, signal: AbortSignal): Promise<void> {
  let track = state.tracks.find(item => item.id === active.trackId);
  while (track !== undefined) {
    if (decoded?.id !== track.id || active.offset < decoded.pcm.byteLength) {
      const { pcm, transfer } = await loadTrack(track, signal, active.offset);
      signal.throwIfAborted();
      await play(pcm, transfer, signal, status => {
        signal.throwIfAborted();
        if (state.phase === "preloading" || state.phase === "ready") publish({ phase: "playing" });
        updateProgress(status, transfer.sourceOffset);
      });
    }
    active.played.add(track.id);
    prepared = undefined;
    track = state.tracks.find(item => !active.played.has(item.id));
    if (track === undefined && state.loop) {
      active.played.clear();
      track = state.tracks[0];
    }
    if (track) {
      active.trackId = track.id;
      active.offset = 0;
    }
  }
  playlistRun = undefined;
  decoded = undefined;
  publish({ phase: "done", currentId: undefined, waveform: undefined, status: undefined });
}

async function togglePlayback(): Promise<void> {
  if (state.connection !== "online" || state.controlling || state.phase === "preloading") return;
  const active = playlistRun;
  if (state.phase === "paused" && active?.paused && !job) {
    active.paused = false;
    await start();
    return;
  }
  if (state.phase !== "playing" && state.phase !== "paused") {
    await start();
    return;
  }
  if (!prepared || !job || !active) return;
  const { transfer } = prepared;
  const { signal } = job;
  const action = state.phase === "paused" ? "resume" : "pause";
  active.paused = action === "pause";
  publish({ controlling: true, error: "" });
  try {
    const status = await control(action, transfer.session);
    if (signal.aborted) return;
    if (state.phase === "playing" || state.phase === "paused") {
      publish({ phase: action === "pause" ? "paused" : "playing" });
      updateProgress(status, transfer.sourceOffset);
    }
  } catch (error) {
    if (!signal.aborted) {
      active.paused = action === "resume";
      publish({ error: localizedMessage(error, messages.errors.commandFailed) });
    }
  } finally {
    if (!signal.aborted) publish({ controlling: false });
  }
}

async function stop(): Promise<void> {
  if (state.controlling) return;
  const epoch = connectionEpoch;
  job?.abort();
  job = undefined;
  playlistRun = undefined;
  if (state.connection !== "online") {
    resetPlayback();
    return;
  }
  publish({ controlling: true, error: "" });
  try {
    await resetDevice();
    if (epoch === connectionEpoch) resetPlayback();
  } catch (error) {
    if (epoch === connectionEpoch) {
      resetPlayback();
      publish({ error: localizedMessage(error, messages.errors.commandFailed) });
    }
  } finally {
    if (epoch === connectionEpoch) publish({ controlling: false });
  }
}

async function removeTracks(id?: string): Promise<void> {
  if (state.controlling || state.tracks.length === 0) return;
  const tracks = id === undefined ? [] : state.tracks.filter(track => track.id !== id);
  if (tracks.length === state.tracks.length) return;
  const stopsPlayback = id === undefined || id === state.currentId;
  publish({ tracks });
  savePlaylist(tracks);
  if (stopsPlayback) {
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
  setLoop(loop: boolean) {
    publish({ loop });
    savePreferences(state);
  },
  setAutoReconnect(autoReconnect: boolean) {
    publish({ autoReconnect });
    savePreferences(state);
    cancelReconnect();
    if (autoReconnect) scheduleReconnect();
  },
  togglePlayback,
  stop,
};
