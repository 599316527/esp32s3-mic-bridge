import { z } from "zod";

const trackSchema = z.object({ id: z.string(), file: z.instanceof(File) });
const tracksSchema = z.array(trackSchema);
const orderSchema = z.array(z.string());

export type SavedTrack = Readonly<z.infer<typeof trackSchema>>;

let database: Promise<IDBDatabase> | undefined;

function openPlaylist(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("micbridge-playlist", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("files", { keyPath: "id" });
      request.result.createObjectStore("playlist");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function readPlaylist(): Promise<SavedTrack[]> {
  const db = await openPlaylist();
  const transaction = db.transaction(["files", "playlist"]);
  const entries = transaction.objectStore("files").getAll();
  const sequence = transaction.objectStore("playlist").get("order");
  await completed(transaction);
  const files = new Map(tracksSchema.parse(entries.result).map(track => [track.id, track]));
  return orderSchema.parse(sequence.result ?? []).map(id => {
    const track = files.get(id);
    if (!track) throw new Error("Stored playlist is missing an audio file");
    return track;
  });
}

export async function writePlaylist(tracks: readonly SavedTrack[]): Promise<void> {
  const db = await openPlaylist();
  const transaction = db.transaction(["files", "playlist"], "readwrite");
  const files = transaction.objectStore("files");
  const keys = files.getAllKeys();
  keys.onsuccess = () => {
    const previous = new Set(keys.result);
    for (const { id, file } of tracks) {
      if (!previous.delete(id)) files.put({ id, file });
    }
    for (const id of previous) files.delete(id);
    transaction.objectStore("playlist").put(tracks.map(track => track.id), "order");
  };
  await completed(transaction);
}
