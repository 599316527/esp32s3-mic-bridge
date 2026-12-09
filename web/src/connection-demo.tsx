import { useEffect, useRef, useState } from "react";
import { IconArrowsDiagonal, IconX } from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "./components/ui/dialog";
import { language, messages } from "./i18n";
import { demoVersion } from "../demo/version";

export function ConnectionDemo() {
  const [open, setOpen] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!open) return;
    const closeFromFrame = (event: MessageEvent<unknown>) => {
      if (event.origin === location.origin && event.source === frame.current?.contentWindow && event.data === "micbridge-demo-close") setOpen(false);
    };
    window.addEventListener("message", closeFromFrame);
    return () => window.removeEventListener("message", closeFromFrame);
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button type="button" className="connection-preview"
          aria-label={messages.bluetoothDemoTitle} title={messages.bluetoothDemoTitle}>
          <img className="connection-illustration" src="/illustrations/bluetooth-routing.webp"
            width="2172" height="724" alt={messages.bluetoothFlowAlt} />
          <Button asChild variant="secondary" size="icon" className="connection-demo-expand size-11">
            <span aria-hidden="true"><IconArrowsDiagonal /></span>
          </Button>
        </button>
      </DialogTrigger>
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
          {open && <iframe ref={frame} src={`/demo/index.html?v=${demoVersion}&lang=${language}`} title={messages.bluetoothDemoTitle} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
