import { demoScriptBytes, demoVersion } from "../demo/version";

type DemoDownload =
  | { readonly phase: "idle" | "failed" }
  | { readonly phase: "loading"; readonly percent: number }
  | { readonly phase: "ready"; readonly script: Blob };

let state: DemoDownload = { phase: "idle" };
const listeners = new Set<() => void>();

function publish(next: DemoDownload): void {
  state = next;
  for (const listener of listeners) listener();
}

async function download(): Promise<void> {
  try {
    const response = await fetch(`/demo/film.js?v=${demoVersion}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(`Demo script returned HTTP ${response.status}`);
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let received = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value.slice());
        received += value.byteLength;
        const percent = Math.min(99, Math.floor(received * 100 / demoScriptBytes));
        if (state.phase === "loading" && percent !== state.percent) publish({ phase: "loading", percent });
      }
    } finally {
      reader.releaseLock();
    }
    if (received !== demoScriptBytes) throw new Error("Unexpected demo script size");
    publish({ phase: "ready", script: new Blob(chunks, { type: "text/javascript" }) });
  } catch (error) {
    console.warn("Could not download MicBridge demo", error);
    publish({ phase: "failed" });
  }
}

export const demoDownload = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  snapshot: () => state,
  start() {
    if (state.phase === "loading" || state.phase === "ready") return;
    publish({ phase: "loading", percent: 0 });
    void download();
  },
};
