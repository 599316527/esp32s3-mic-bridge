import type { AudioConnection, ConnectionKind } from "./api";
import { createDevices } from "./devices";
import type { DeviceState } from "./devices";
import { feedback } from "./feedback";
import { messages } from "./i18n";
import { notifyStreamDisconnected } from "./notifications";
import type { AudioFormat } from "./pcm";
import { readAudioDuration } from "./pcm";
import { compressionFirmwareVersion, deleteFirmwareVersion, downloadAudio, fileNameFirmwareVersion, readStorageSegments } from "./offline-transfer";
import type { DownloadFile } from "./offline-transfer";
import { readPlaylist, writePlaylist } from "./playlist-storage";
import type { SavedTrack } from "./playlist-storage";
import { readPreferences, savePreferences } from "./preferences";
import type { PlaybackMode, Preferences } from "./preferences";
import { createTrackAudio, createTrackStream } from "./track-stream";
import type { TrackState } from "./track-stream";
import { LocalizedError, localizedMessage } from "./ui-error";
import { stopDevice } from "./upload";

export type Track = SavedTrack & { duration: number | undefined };

type PlayerState = DeviceState & Preferences & Omit<TrackState, "phase"> & {
  entered: boolean;
  mode: "stream" | "offline";
  tracks: Track[];
  currentId: string | undefined;
  phase: TrackState["phase"] | "idle" | "done";
  controlling: boolean;
  storedBytes: number | undefined;
};

let state: PlayerState = {
  entered: false, mode: "stream", devices: [], choosing: undefined,
  tracks: [], currentId: undefined, waveform: undefined, progress: undefined,
  phase: "idle", controlling: false, storedBytes: undefined, ...readPreferences(),
};
const listeners = new Set<() => void>();
let restoration: Promise<void> | undefined;
let active: ReturnType<typeof createTrackStream> | undefined;
let upcoming: { id: string; audio: ReturnType<typeof createTrackAudio> } | undefined;

function publish(change: Partial<PlayerState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

const devices = createDevices(current => {
  const leftOffline = state.mode === "offline" && state.entered && current.devices.length === 0;
  publish(leftOffline ? { ...current, entered: false } : current);
  if (!state.entered) {
    if (current.devices.some(device => device.state === "online")) {
      restoration ??= restorePlaylist();
      void restoration.then(() => {
        if (!state.devices.some(device => device.state === "online")) return;
        publish({ entered: true });
        preloadFirst();
      });
    }
    return;
  }
  syncTrack();
  preloadFirst();
}, device => {
  if (active?.started() && state.phase === "playing") {
    feedback.toast("warning", device.error || messages.streamDisconnectedBody(device.name));
    notifyStreamDisconnected(device.name);
  } else if (device.error && !state.controlling) {
    feedback.toast("warning", device.error);
  }
}, () => {
  if (state.mode === "offline" || state.controlling) return;
  if (state.phase === "preloading") active?.start();
  else void togglePlayback();
}, () => {
  void skipTrack();
});
devices.setAutoReconnect(state.autoReconnect);

function onlineLinks(): ReadonlyMap<string, AudioConnection | undefined> {
  return new Map(state.devices.map(device => [device.id, devices.connection(device.id)]));
}

function syncTrack(): void {
  active?.sync(onlineLinks());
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
    feedback.toast("warning", messages.playlistRestoreFailed);
  }
}

function savePlaylist(tracks: readonly Track[]): void {
  void writePlaylist(tracks).then(() => {
    publish({ storedBytes: totalBytes(tracks) });
  }, error => {
    console.warn(error);
    feedback.toast("warning", messages.playlistSaveFailed);
  });
}

function setDuration(id: string, duration: number): void {
  publish({ tracks: state.tracks.map(track => track.id === id ? { ...track, duration } : track) });
}

async function readDuration(track: Track): Promise<void> {
  const duration = await readAudioDuration(track.file);
  if (duration !== undefined) setDuration(track.id, duration);
}

function addFiles(files: readonly File[]): void {
  if (files.length === 0) return;
  const added = files.map(file => ({ id: crypto.randomUUID(), file, duration: undefined }));
  const tracks = [...state.tracks, ...added];
  publish({ tracks });
  savePlaylist(tracks);
  added.forEach(readDuration);
  preloadNext();
  preloadFirst();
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
  preloadNext();
  preloadFirst();
}

function nextTrack(id: string, skipCurrent = false): Track | undefined {
  const index = state.tracks.findIndex(track => track.id === id);
  if (index < 0) return;
  if (state.playbackMode === "single" && !skipCurrent) return state.tracks[index];
  return state.tracks[index + 1] ?? (state.playbackMode === "all" ? state.tracks[0] : undefined);
}

function clearUpcoming(): void {
  upcoming?.audio.close();
  upcoming = undefined;
}

function preloadNext(): void {
  if (state.playbackMode === "single") {
    clearUpcoming();
    return;
  }
  if (state.phase !== "playing" || !state.currentId || !state.progress || state.progress.total - state.progress.played > 5) return;
  const track = nextTrack(state.currentId);
  if (upcoming?.id === track?.id) return;
  clearUpcoming();
  if (!track) return;
  const audio = createTrackAudio(track.file);
  upcoming = { id: track.id, audio };
  void Promise.all([...onlineLinks().values()].flatMap(link => link
    ? [audio.preload({ sampleRate: state.compress ? 48000 : link.sampleRate, channels: link.channels })] : []))
    .catch(error => { if (upcoming?.audio === audio) console.warn("Could not preload the next audio", error); });
}

function clearTrack(phase: "idle" | "done"): void {
  active?.close();
  active = undefined;
  clearUpcoming();
  publish({ phase, currentId: undefined, waveform: undefined, progress: undefined });
}

function loadTrack(track: Track, autoplay: boolean): void {
  const audio = upcoming?.id === track.id ? upcoming.audio : createTrackAudio(track.file);
  if (upcoming?.audio === audio) upcoming = undefined;
  else clearUpcoming();
  active?.close();
  const run = createTrackStream(audio, autoplay, state.compress, {
    update(snapshot) {
      const duration = snapshot.progress?.total;
      if (duration && state.tracks.find(item => item.id === track.id)?.duration !== duration) {
        setDuration(track.id, duration);
      }
      publish(snapshot);
      preloadNext();
    },
    ended() {
      const next = nextTrack(track.id);
      if (next) loadTrack(next, true);
      else clearTrack("done");
    },
    participantFailed(id, message) {
      const device = state.devices.find(device => device.id === id);
      feedback.toast("error", device ? `${device.name}: ${message}` : message);
    },
    failed() {
      clearTrack("idle");
    },
  });
  active = run;
  publish({
    currentId: track.id, phase: "preloading", waveform: undefined, progress: undefined,
  });
  syncTrack();
}

function preloadFirst(): void {
  const track = state.tracks[0];
  if (!track || !state.entered || state.mode === "offline" || state.controlling || state.phase === "done" ||
      active?.started() || state.currentId === track.id ||
      !state.devices.some(device => device.state === "online")) return;
  loadTrack(track, false);
}

async function togglePlayback(): Promise<void> {
  if (state.controlling || state.phase === "preloading" ||
      !state.devices.some(device => device.state === "online")) return;
  const run = active;
  if (!run) {
    const first = state.tracks[0];
    if (first) loadTrack(first, true);
    return;
  }
  if (state.phase === "ready") {
    run.start();
    return;
  }
  if (state.phase === "playing" || state.phase === "paused") {
    publish({ controlling: true });
    try {
      await run.pausePlayback(state.phase === "playing");
    } finally {
      publish({ controlling: false });
    }
  }
}

async function stop(): Promise<boolean> {
  if (state.controlling) return false;
  publish({ controlling: true });
  clearTrack("idle");
  const results = await Promise.allSettled([...onlineLinks().values()].map(link => link && stopDevice(link)));
  const failure = results.find(result => result.status === "rejected");
  publish({ controlling: false });
  if (failure) feedback.toast("error", localizedMessage(failure.reason, messages.errors.commandFailed));
  return failure === undefined;
}

async function skipTrack(): Promise<void> {
  if (state.mode === "offline" || state.controlling || !state.currentId || state.tracks.length < 2) return;
  const autoplay = Boolean(active?.started() && state.phase !== "paused");
  const next = nextTrack(state.currentId, true);
  if (!await stop()) return;
  if (next) loadTrack(next, autoplay);
  else clearTrack("done");
}

async function removeTracks(id?: string | readonly string[]): Promise<void> {
  if (state.controlling || state.tracks.length === 0) return;
  const ids = id === undefined ? undefined : new Set(typeof id === "string" ? [id] : id);
  const tracks = ids === undefined ? [] : state.tracks.filter(track => !ids.has(track.id));
  if (tracks.length === state.tracks.length) return;
  const stopsPlayback = ids === undefined || state.currentId !== undefined && ids.has(state.currentId);
  publish({ tracks });
  savePlaylist(tracks);
  preloadNext();
  if (stopsPlayback) {
    if (await stop()) preloadFirst();
  }
}

export const player = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  snapshot: () => state,
  connect(kind: ConnectionKind, bundledVersion: string, mode: PlayerState["mode"] = "stream") {
    if (!state.entered && state.choosing === undefined) publish({ mode });
    return devices.add(kind, bundledVersion, !state.entered);
  },
  reconnect: devices.reconnect,
  removeDevice: devices.remove,
  renameDevice: devices.rename,
  restartDevice: devices.restart,
  async readDeviceStorage(id: string) {
    const link = devices.connection(id);
    const storage = link?.offline;
    if (!storage) throw new LocalizedError(messages.deviceDownload.unavailable);
    const status = await storage.read();
    const version = link.firmwareVersion ?? "";
    const metadata = version.localeCompare(deleteFirmwareVersion, "en", { numeric: true }) >= 0 ? "formats" :
      version.localeCompare(fileNameFirmwareVersion, "en", { numeric: true }) >= 0 ? "names" :
      version.localeCompare(compressionFirmwareVersion, "en", { numeric: true }) >= 0 ? "durations" : "sizes";
    return { ...status, ...await readStorageSegments(storage, status.used, metadata) };
  },
  async syncDeviceAudio(id: string, files: readonly DownloadFile[], update: Parameters<typeof downloadAudio>[2],
    deletions?: { offsets: readonly number[]; revision: number; onDeleted: (offset: number) => void }): Promise<void> {
    if (state.controlling || active?.started()) throw new LocalizedError(messages.deviceDownload.busy);
    const link = devices.connection(id);
    if (!link?.offline) throw new LocalizedError(messages.deviceDownload.unavailable);
    publish({ controlling: true });
    clearTrack("idle");
    try {
      await stopDevice(link);
      if (deletions) {
        let revision = deletions.revision;
        for (const offset of [...deletions.offsets].sort((a, b) => b - a)) {
          if ((await link.offline.delete(offset, revision++)).result !== 0) {
            throw new LocalizedError(messages.deviceDownload.deleteFailed);
          }
          deletions.onDeleted(offset);
        }
      }
      if (files.length) await downloadAudio(link.offline, files, update);
    } finally {
      publish({ controlling: false });
      preloadFirst();
    }
  },
  async setDeviceFormat(id: string, format: AudioFormat): Promise<void> {
    if (state.controlling || active?.started()) throw new LocalizedError(messages.deviceSampleRate.busy);
    publish({ controlling: true });
    try {
      await devices.setFormat(id, format);
    } finally {
      publish({ controlling: false });
      preloadFirst();
    }
  },
  addFiles,
  removeTracks,
  reorder,
  setPlaybackMode(playbackMode: PlaybackMode) {
    publish({ playbackMode });
    savePreferences(state);
    preloadNext();
  },
  async playTrack(id: string): Promise<void> {
    if (state.controlling || !state.devices.some(device => device.state === "online")) return;
    const track = state.tracks.find(track => track.id === id);
    if (track && await stop()) loadTrack(track, true);
  },
  seek(seconds: number) {
    if (!active || state.controlling || !state.progress || !Number.isFinite(seconds) ||
        !state.devices.some(device => device.state === "online")) return;
    clearUpcoming();
    active.seek(seconds);
  },
  canChangeCompression: () => !state.controlling && !active?.started(),
  async setCompression(compress: boolean) {
    if (compress === state.compress || state.controlling || active?.started()) return;
    publish({ compress });
    savePreferences(state);
    if (!active || await stop()) preloadFirst();
  },
  setAutoReconnect(autoReconnect: boolean) {
    publish({ autoReconnect });
    savePreferences(state);
    devices.setAutoReconnect(autoReconnect);
  },
  togglePlayback,
  stop,
};
