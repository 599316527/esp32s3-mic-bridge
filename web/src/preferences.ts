import { z } from "zod";
import { sampleRates } from "./api";

const key = "micbridge:preferences";
export const playbackModes = ["none", "all", "single"] as const;
export type PlaybackMode = typeof playbackModes[number];
const schema = z.object({
  playbackMode: z.enum(playbackModes).default("none").catch("none"),
  compress: z.boolean().default(false).catch(false),
  autoReconnect: z.boolean().default(true).catch(true),
});

const offlineKey = "micbridge:offline-preferences";
const offlineFileSchema = z.object({
  sampleRate: z.number().refine(value => sampleRates.some(rate => rate === value)).optional().catch(undefined),
  channels: z.union([z.literal(1), z.literal(2)]).optional().catch(undefined),
  compress: z.boolean().optional().catch(undefined),
  storeNames: z.boolean().optional().catch(undefined),
});
const offlineSchema = z.object({
  format: offlineFileSchema.pick({ sampleRate: true, channels: true }).optional().catch(undefined),
  compress: z.boolean().catch(false),
  storeNames: z.boolean().catch(false),
  files: z.record(offlineFileSchema).catch({}),
});

export type Preferences = Readonly<z.infer<typeof schema>>;
export type OfflinePreferences = Readonly<z.infer<typeof offlineSchema>>;

export function readPreferences(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (stored?.playbackMode === undefined && stored?.loop === true) stored.playbackMode = "all";
    const value = schema.safeParse(stored);
    if (value.success) return value.data;
  } catch (error) {
    console.warn("Could not read MicBridge preferences", error);
  }
  return schema.parse({});
}

export function savePreferences({ playbackMode, compress, autoReconnect }: Preferences): void {
  try {
    localStorage.setItem(key, JSON.stringify({ playbackMode, compress, autoReconnect }));
  } catch (error) {
    console.warn("Could not save MicBridge preferences", error);
  }
}

export function readOfflinePreferences(): OfflinePreferences {
  try {
    const value = offlineSchema.safeParse(JSON.parse(localStorage.getItem(offlineKey) ?? "{}"));
    if (value.success) return value.data;
  } catch (error) {
    console.warn("Could not read MicBridge offline preferences", error);
  }
  return offlineSchema.parse({});
}

export function saveOfflinePreferences(preferences: OfflinePreferences): void {
  try {
    localStorage.setItem(offlineKey, JSON.stringify(preferences));
  } catch (error) {
    console.warn("Could not save MicBridge offline preferences", error);
  }
}
