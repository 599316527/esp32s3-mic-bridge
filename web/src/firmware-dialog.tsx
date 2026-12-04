import { IconDeviceUsb } from "@tabler/icons-react";
import { Dialog } from "radix-ui";
import { useRef, useState } from "react";
import { Button } from "./components/ui/button";
import type { FlashProgress } from "./firmware";
import { messages } from "./i18n";

type FlashState = { readonly phase: "idle" | "selecting" | "preparing" | "success" }
  | FlashProgress | { readonly phase: "error"; readonly message: string };

export function FirmwareButton({ disabled, version }: {
  readonly disabled: boolean;
  readonly version: string | null | undefined;
}) {
  const [state, setState] = useState<FlashState>({ phase: "idle" });
  const [open, setOpen] = useState(false);
  const pending = useRef(false);
  const serial = window.isSecureContext ? navigator.serial : undefined;
  const busy = state.phase !== "idle" && state.phase !== "success" && state.phase !== "error";
  const versionLabel = version ? messages.flash.version(version) :
    version === null ? messages.flash.versionUnavailable : messages.flash.versionLoading;

  async function start(): Promise<void> {
    if (disabled || !serial || !version || pending.current) return;
    pending.current = true;
    setState({ phase: "selecting" });
    let port: SerialPort | undefined;
    let firmware: typeof import("./firmware") | undefined;
    const preventClose = (event: BeforeUnloadEvent) => event.preventDefault();
    try {
      port = await serial.requestPort();
      window.addEventListener("beforeunload", preventClose);
      setState({ phase: "preparing" });
      const moduleUrl = new URL("./firmware.js", import.meta.url);
      const module: typeof import("./firmware") = await import(moduleUrl.href);
      firmware = module;
      await module.flashFirmware(port, version, setState);
      setState({ phase: "success" });
    } catch (error) {
      if (!port && error instanceof DOMException && error.name === "NotFoundError") {
        setState({ phase: "idle" });
      } else if (firmware && error instanceof firmware.FirmwareError) {
        if (error.cause !== undefined) console.warn(error);
        setState({ phase: "error", message: error.message });
      } else {
        console.warn(error);
        const message = !port ? messages.flash.portSelectionFailed :
          !firmware ? messages.flash.moduleLoadFailed : messages.flash.writeFailed;
        setState({ phase: "error", message });
      }
    } finally {
      window.removeEventListener("beforeunload", preventClose);
      pending.current = false;
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={next => {
      if (pending.current) return;
      if (next) setState({ phase: "idle" });
      setOpen(next);
    }}>
      <Dialog.Trigger asChild>
        <Button type="button" variant="ghost" size="lg" className="min-h-11"
          disabled={disabled} aria-describedby="bundled-firmware-version">
          <IconDeviceUsb aria-hidden="true" />{messages.flash.title}
        </Button>
      </Dialog.Trigger>
      <span id="bundled-firmware-version" className="text-sm text-muted-foreground" role="status">{versionLabel}</span>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2*var(--gutter))] w-[calc(100%-2*var(--gutter))] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-popover p-6 text-popover-foreground sm:p-10"
          onEscapeKeyDown={event => { if (pending.current) event.preventDefault(); }}
          onInteractOutside={event => { if (pending.current) event.preventDefault(); }}
        >
          <Dialog.Title className="text-2xl font-semibold sm:text-3xl">{messages.flash.title}</Dialog.Title>
          <p className="mt-2 text-sm font-medium" role="status">{versionLabel}</p>
          <Dialog.Description className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            {messages.flash.board} {serial ? messages.flash.cable : messages.flash.browser}
          </Dialog.Description>
          <img className="connection-illustration mx-auto mt-6 block sm:mt-8" src="/illustrations/firmware-flash.webp"
            width="2172" height="724" alt={messages.flash.illustrationAlt} />
          <p className="text-sm not-empty:mt-2" role="status">
            {state.phase === "error" ? "" : messages.flash.status[state.phase]}{state.phase === "writing" && ` ${state.percent}%`}
          </p>
          {state.phase === "error" && (
            <p className="mt-2 text-sm break-words text-destructive" role="alert">{messages.flash.failed} {state.message}</p>
          )}
          {state.phase === "writing" && (
            <progress className="firmware-progress" value={state.percent} max={100} aria-label={messages.flash.progress} />
          )}
          <div className="mt-6 flex flex-wrap justify-end gap-2 sm:mt-8">
            <Dialog.Close asChild>
              <Button type="button" variant="ghost" className="min-h-11" disabled={busy}>{messages.flash.close}</Button>
            </Dialog.Close>
            {serial && state.phase !== "success" && (
              <Button type="button" className="min-h-11" disabled={busy || !version} onClick={() => void start()}>
                {state.phase === "error" ? messages.flash.retry : messages.flash.choose}
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
