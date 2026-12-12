import { IconDeviceUsb } from "@tabler/icons-react";
import { useRef, useState } from "react";
import { Button } from "./components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./components/ui/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { feedback } from "./feedback";
import type { FlashProgress } from "./firmware";
import { picoBootDevice, type FirmwareVersions, type SerialFirmwareBoard } from "./firmware-version";
import { messages } from "./i18n";
import { isDeviceSelectionCancelled } from "./ui-error";

type FlashState = { readonly phase: "idle" | "selecting" | "preparing" | "success" | "error" } | FlashProgress;

export function FirmwareButton({ disabled, versions }: {
  readonly disabled: boolean;
  readonly versions: FirmwareVersions | null | undefined;
}) {
  const [state, setState] = useState<FlashState>({ phase: "idle" });
  const [open, setOpen] = useState(false);
  const [board, setBoard] = useState<SerialFirmwareBoard | "pico">("esp32");
  const [eraseAll, setEraseAll] = useState(false);
  const pending = useRef(false);
  const serial = window.isSecureContext ? navigator.serial : undefined;
  const usb = window.isSecureContext ? navigator.usb : undefined;
  const pico = board === "pico";
  const sticks3 = board === "sticks3";
  const supported = pico ? Boolean(usb) : Boolean(serial);
  const busy = state.phase !== "idle" && state.phase !== "success" && state.phase !== "error";
  const version = pico ? versions?.pico?.version : sticks3 ? versions?.sticks3?.version : versions?.version;
  const versionStatus = versions === undefined ? messages.flash.versionLoading : messages.flash.versionUnavailable;
  const bundledVersionLabel = versions ? `v${versions.version}` : versionStatus;

  async function start(): Promise<void> {
    if (disabled || !supported || !versions || !version || pending.current) return;
    pending.current = true;
    setState({ phase: "selecting" });
    let port: SerialPort | undefined;
    let device: USBDevice | undefined;
    let firmware: typeof import("./firmware") | undefined;
    let modifyingFlash = false;
    const update = (progress: FlashProgress) => {
      if (progress.phase === "erasing" || progress.phase === "writing" || progress.phase === "verifying") modifyingFlash = true;
      setState(progress);
    };
    const preventClose = (event: BeforeUnloadEvent) => event.preventDefault();
    try {
      if (pico) device = await usb?.requestDevice({ filters: [picoBootDevice] });
      else port = await serial?.requestPort();
      window.addEventListener("beforeunload", preventClose);
      setState({ phase: "preparing" });
      const moduleUrl = new URL("./firmware.js", import.meta.url);
      const module: typeof import("./firmware") = await import(moduleUrl.href);
      firmware = module;
      if (device && versions.pico) await module.flashPicoFirmware(device, versions.pico, update, eraseAll);
      if (port && board !== "pico") await module.flashFirmware(port, board, version, update, eraseAll);
      setState({ phase: "success" });
      feedback.toast("success", messages.flash.status.success);
    } catch (error) {
      if (!port && !device && isDeviceSelectionCancelled(error)) {
        setState({ phase: "idle" });
        feedback.toast("info", messages.errors.deviceChooserCancelled);
      } else {
        const localized = firmware && error instanceof firmware.FlashError;
        if (!localized || error.cause !== undefined) console.warn(error);
        const message = localized ? error.message :
          !port && !device ? (pico ? messages.flash.picoSelectionFailed : messages.flash.portSelectionFailed) :
          !firmware ? messages.flash.moduleLoadFailed : messages.flash.writeFailed;
        setState({ phase: "error" });
        if (modifyingFlash) {
          feedback.alert({
            title: messages.flash.failed,
            message,
            action: { label: messages.flash.retry, run: () => void start() },
          });
        } else {
          feedback.toast("error", `${messages.flash.failed} ${message}`);
        }
      }
    } finally {
      window.removeEventListener("beforeunload", preventClose);
      pending.current = false;
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => {
      if (pending.current) return;
      if (next) {
        setState({ phase: "idle" });
        setEraseAll(false);
      }
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="lg" className="h-auto min-h-11 min-w-0 shrink"
          disabled={disabled}>
          <IconDeviceUsb aria-hidden="true" />{messages.flash.title}
          <span className="firmware-version-badge" role="status">{bundledVersionLabel}</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2*var(--gutter))] w-[calc(100%-2*var(--gutter))] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-popover p-6 text-popover-foreground sm:p-10"
        onEscapeKeyDown={event => { if (pending.current) event.preventDefault(); }}
        onInteractOutside={event => { if (pending.current) event.preventDefault(); }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <DialogTitle className="text-2xl font-semibold sm:text-3xl">{messages.flash.title}</DialogTitle>
          <span className="firmware-version-badge" role="status">
            {version ? `v${version}` : versionStatus}
          </span>
        </div>
        <label className="mt-5 block" htmlFor="firmware-board">
          <select id="firmware-board" aria-label={messages.flash.boardLabel} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            value={board} disabled={busy} onChange={event => {
          const value = event.currentTarget.value;
          setBoard(value === "pico" || value === "sticks3" ? value : "esp32");
          setState({ phase: "idle" });
          setEraseAll(false);
        }}>
            <option value="esp32">{messages.flash.esp32BoardOption}</option>
            <option value="sticks3">{messages.flash.sticks3BoardOption}</option>
            <option value="pico">{messages.flash.picoBoardOption}</option>
          </select>
        </label>
        <div className="mt-4">
            <DialogDescription className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
              {pico ? `${messages.flash.picoBootsel}${usb ? "" : ` ${messages.flash.picoBrowser}`}` :
                serial ? (sticks3 ? messages.flash.sticks3Boot : messages.flash.cable) : messages.flash.browser}
            </DialogDescription>
            {board === "esp32" && <img className="connection-illustration mx-auto mt-6 block sm:mt-8" src="/illustrations/firmware-flash.webp"
              width="2172" height="724" alt={messages.flash.illustrationAlt} />}
        </div>
        <p className="text-sm not-empty:mt-2" role="status">
          {state.phase === "error" || state.phase === "success" ? "" : state.phase === "selecting" && pico ? messages.flash.picoSelecting :
            messages.flash.status[state.phase]}{state.phase === "writing" && ` ${state.percent}%`}
        </p>
        {state.phase === "writing" && (
          <progress className="firmware-progress" value={state.percent} max={100} aria-label={messages.flash.progress} />
        )}
        <footer className="mt-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 sm:mt-8">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-medium">
                  <input type="checkbox" className="size-4 accent-[var(--action)]" checked={eraseAll}
                    disabled={busy || state.phase === "success"} onChange={event => setEraseAll(event.currentTarget.checked)} />
                  {messages.flash.eraseFlash}
                </label>
              </TooltipTrigger>
              <TooltipContent align="start">{messages.flash.eraseFlashWarning}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="ghost" className="min-h-11" disabled={busy}>{messages.flash.close}</Button>
            </DialogClose>
            {supported && state.phase !== "success" && (
              <Button type="button" className="min-h-11" disabled={busy || !version} onClick={() => void start()}>
                {state.phase === "error" ? messages.flash.retry : pico ? messages.flash.picoChoose : messages.flash.choose}
              </Button>
            )}
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
