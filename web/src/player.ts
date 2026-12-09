import type { AudioConnection, ConnectionKind } from "./api";
import { createDevices } from "./devices";
import type { DeviceState } from "./devices";
import { messages } from "./i18n";
import { notifyStreamDisconnected } from "./notifications";
import { readPlaylist, writePlaylist } from "./playlist-storage";
import type { SavedTrack } from "./playlist-storage";
import { readPreferences, savePreferences } from "./preferences";
import type { Preferences } from "./preferences";
import { createTrackStream } from "./track-stream";
import type { TrackState } from "./track-stream";
import { localizedMessage } from "./ui-error";
import { stopDevice } from "./upload";

export type Track = SavedTrack & { duration: number | undefined };

type PlayerState = DeviceState & Preferences & Omit<TrackState, "phase"> & {
  entered: boolean;
  tracks: Track[];
  currentId: string | undefined;
  phase: TrackState["phase"] | "idle" | "done";
  controlling: boolean;
  error: string;
  storageError: string;
  storedBytes: number | undefined;
};

let state: PlayerState = {
  entered: false, devices: [], choosing: undefined, connectionError: "", connectionKind: undefined,
  tracks: [], currentId: undefined, waveform: undefined, progress: undefined, streamErrors: new Map(),
  phase: "idle", controlling: false, error: "", storageError: "", storedBytes: undefined, ...readPreferences(),
};
const listeners = new Set<() => void>();
const played = new Set<string>();
let restoration: Promise<void> | undefined;
let active: ReturnType<typeof createTrackStream> | undefined;

function publish(change: Partial<PlayerState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

const devices = createDevices(current => {
  publish(current);
  if (!state.entered) {
    if (current.devices.some(device => device.state === "online")) {
      restoration ??= restorePlaylist().then(() => {
        publish({ entered: true });
        preloadFirst();
      });
    }
    return;
  }
  syncTrack();
  preloadFirst();
}, device => {
  if (active?.started() && state.phase === "playing") notifyStreamDisconnected(device.name);
}, () => {
  if (state.controlling) return;
  if (state.phase === "preloading") active?.start();
  else void togglePlayback();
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
  preloadFirst();
}

function clearTrack(phase: "idle" | "done"): void {
  active?.close();
  active = undefined;
  played.clear();
  publish({ phase, currentId: undefined, waveform: undefined, progress: undefined, streamErrors: new Map() });
}

function loadTrack(track: Track, autoplay: boolean): void {
  active?.close();
  const run = createTrackStream(track.file, autoplay, {
    update(snapshot) {
      const duration = snapshot.progress?.total;
      if (duration && state.tracks.find(item => item.id === track.id)?.duration !== duration) {
        setDuration(track.id, duration);
      }
      publish(snapshot);
    },
    ended() {
      played.add(track.id);
      let next = state.tracks.find(item => !played.has(item.id));
      if (!next && state.loop) {
        played.clear();
        next = state.tracks[0];
      }
      if (next) loadTrack(next, true);
      else clearTrack("done");
    },
    failed(error) {
      clearTrack("idle");
      publish({ error });
    },
  });
  active = run;
  publish({
    currentId: track.id, phase: "preloading", waveform: undefined, progress: undefined,
    streamErrors: new Map(), error: "",
  });
  syncTrack();
}

function preloadFirst(): void {
  const track = state.tracks[0];
  if (!track || !state.entered || state.controlling || state.phase === "done" ||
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
    publish({ controlling: true, error: "" });
    try {
      await run.pausePlayback(state.phase === "playing");
    } finally {
      publish({ controlling: false });
    }
  }
}

async function stop(): Promise<void> {
  if (state.controlling) return;
  publish({ controlling: true, error: "" });
  clearTrack("idle");
  const results = await Promise.allSettled([...onlineLinks().values()].map(link => link && stopDevice(link)));
  const failure = results.find(result => result.status === "rejected");
  publish({ controlling: false, error: failure ? localizedMessage(failure.reason, messages.errors.commandFailed) : "" });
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
    if (state.error === "") preloadFirst();
  }
}

export const player = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  snapshot: () => state,
  connect(kind: ConnectionKind, bundledVersion: string) {
    return devices.add(kind, bundledVersion);
  },
  reconnect: devices.reconnect,
  removeDevice: devices.remove,
  renameDevice: devices.rename,
  restartDevice: devices.restart,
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
    devices.setAutoReconnect(autoReconnect);
  },
  togglePlayback,
  stop,
};
