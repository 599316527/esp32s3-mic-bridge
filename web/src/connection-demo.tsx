import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { IconVideo, IconX } from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "./components/ui/dialog";
import { demoDownload } from "./demo-download";
import { feedback } from "./feedback";
import { language, messages } from "./i18n";
import { demoVersion } from "../demo/version";

const canMoveFrame = "moveBefore" in Element.prototype;

function placeFrame(frame: HTMLIFrameElement, target: HTMLElement): void {
  if (frame.parentElement === target) return;
  if (frame.isConnected && "moveBefore" in target && typeof target.moveBefore === "function") {
    target.moveBefore(frame, null);
  } else {
    target.append(frame);
  }
}

function DemoProgress({ percent }: { readonly percent: number }) {
  return (
    <div className="connection-demo-status flex flex-col items-center gap-3 text-center text-sm">
      <div className="grid size-20 place-items-center tabular-nums" role="progressbar"
        aria-label={messages.bluetoothDemoLoading} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <svg className="col-start-1 row-start-1 size-full" viewBox="0 0 80 80" fill="none" aria-hidden="true">
          <circle className="stroke-border" cx="40" cy="40" r="35" strokeWidth="5" />
          <circle className="stroke-ring" cx="40" cy="40" r="35" strokeWidth="5"
            pathLength="100" strokeDasharray="100" strokeDashoffset={100 - percent}
            transform="rotate(-90 40 40)" />
        </svg>
        <span className="col-start-1 row-start-1 font-medium" aria-hidden="true">{percent}%</span>
      </div>
      <span aria-hidden="true">{messages.bluetoothDemoLoading}</span>
    </div>
  );
}

function DemoError({ retry }: { readonly retry: () => void }) {
  return (
    <div className="connection-demo-status flex flex-col items-center gap-3 text-center text-sm">
      <Button type="button" variant="secondary" onClick={retry}>{messages.flash.retry}</Button>
    </div>
  );
}

export function ConnectionDemo() {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<"preparing" | "ready" | "failed">("preparing");
  const parking = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const download = useSyncExternalStore(demoDownload.subscribe, demoDownload.snapshot);
  const script = download.phase === "ready" ? download.script : undefined;
  const prepare = canMoveFrame || open;
  const failed = download.phase === "failed" || download.phase === "ready" && phase === "failed";

  useEffect(() => {
    if (open && failed) feedback.toast("error", messages.bluetoothDemoFailed);
  }, [open, failed]);

  const close = useCallback(() => {
    if (canMoveFrame && frame.current && parking.current) {
      frame.current.contentWindow?.postMessage("micbridge-demo-reset", location.origin);
      placeFrame(frame.current, parking.current);
    }
    setOpen(false);
  }, []);

  const attachStage = useCallback((node: HTMLDivElement | null) => {
    stage.current = node;
    if (node && frame.current) placeFrame(frame.current, node);
  }, []);

  useEffect(() => {
    const target = stage.current ?? parking.current;
    if (!script || !prepare || !target) return;
    setPhase("preparing");
    const url = URL.createObjectURL(script);
    const player = document.createElement("iframe");
    player.hidden = true;
    player.title = messages.bluetoothDemoTitle;
    player.src = `/demo/index.html?v=${demoVersion}&lang=${language}&preloaded=1`;
    player.addEventListener("load", () => {
      player.contentWindow?.postMessage({ type: "micbridge-demo-start", source: url }, location.origin);
    }, { once: true });
    const fail = () => {
      player.hidden = true;
      setPhase("failed");
    };
    const timer = setTimeout(fail, 30_000);
    const receive = (event: MessageEvent<unknown>) => {
      if (event.origin !== location.origin || event.source !== player.contentWindow) return;
      switch (event.data) {
        case "micbridge-demo-close": close(); break;
        case "micbridge-demo-ready":
          clearTimeout(timer);
          player.hidden = false;
          setPhase("ready");
          break;
        case "micbridge-demo-failed":
          clearTimeout(timer);
          fail();
          break;
      }
    };
    window.addEventListener("message", receive);
    frame.current = player;
    target.append(player);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      frame.current = null;
      player.remove();
      URL.revokeObjectURL(url);
    };
  }, [script, prepare, attempt, close]);

  useEffect(() => {
    if (open && phase === "ready") {
      frame.current?.contentWindow?.postMessage("micbridge-demo-play", location.origin);
    }
  }, [open, phase]);

  return (
    <Dialog open={open} onOpenChange={next => {
      if (!next) {
        close();
        return;
      }
      if (download.phase === "idle") demoDownload.start();
      setOpen(true);
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" className="min-h-11">
          <IconVideo data-icon="inline-start" aria-hidden="true" />
          {messages.bluetoothDemoWatch}
        </Button>
      </DialogTrigger>
      <div ref={parking} hidden />
      <DialogContent className="connection-demo-dialog fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-popover p-3 text-popover-foreground"
        aria-describedby={undefined}>
        <DialogTitle className="sr-only">{messages.bluetoothDemoTitle}</DialogTitle>
        <div className="flex min-h-11 justify-end">
          <DialogClose asChild>
            <Button type="button" variant="ghost" size="icon" className="size-11"
              aria-label={messages.flash.close} title={messages.flash.close}><IconX aria-hidden="true" /></Button>
          </DialogClose>
        </div>
        <div className="connection-demo">
          <div ref={attachStage} />
          {download.phase === "failed" ? (
            <DemoError retry={demoDownload.start} />
          ) : download.phase === "ready" ? (
            phase === "failed" ? <DemoError retry={() => setAttempt(previous => previous + 1)} /> :
            phase === "preparing" ? <p className="connection-demo-status text-center text-sm" role="status">
              {messages.bluetoothDemoPreparing}
            </p> : null
          ) : (
            <DemoProgress percent={download.phase === "loading" ? download.percent : 0} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
