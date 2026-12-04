import { z } from "zod";

const key = "micbridge:preferences";
const schema = z.object({
  preload: z.number().int().min(3).max(30).default(3).catch(3),
  loop: z.boolean().default(false).catch(false),
  autoReconnect: z.boolean().default(true).catch(true),
});

export type Preferences = Readonly<z.infer<typeof schema>>;

export function readPreferences(): Preferences {
  try {
    const value = schema.safeParse(JSON.parse(localStorage.getItem(key) ?? "{}"));
    if (value.success) return value.data;
  } catch (error) {
    console.warn("Could not read MicBridge preferences", error);
  }
  return schema.parse({});
}

export function savePreferences({ preload, loop, autoReconnect }: Preferences): void {
  try {
    localStorage.setItem(key, JSON.stringify({ preload, loop, autoReconnect }));
  } catch (error) {
    console.warn("Could not save MicBridge preferences", error);
  }
}
