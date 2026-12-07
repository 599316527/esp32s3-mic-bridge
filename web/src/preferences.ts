import { z } from "zod";

const key = "micbridge:preferences";
const schema = z.object({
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

export function savePreferences({ loop, autoReconnect }: Preferences): void {
  try {
    localStorage.setItem(key, JSON.stringify({ loop, autoReconnect }));
  } catch (error) {
    console.warn("Could not save MicBridge preferences", error);
  }
}
