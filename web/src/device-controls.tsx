import { useId } from "react";
import {
  IconBluetooth, IconCircleArrowUp, IconDevices, IconLoader2, IconPlugConnectedX, IconPower, IconRefresh, IconUsb, IconX,
} from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { ButtonGroup } from "./components/ui/button-group";
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from "./components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { DeviceEditDialog } from "./device-edit-dialog";
import type { Device } from "./devices";
import type { FirmwareVersions } from "./firmware-version";
import { messages } from "./i18n";
import { player } from "./player";

function DeviceStatus({ device, versions, showFormat = true }: {
  device: Device; versions: FirmwareVersions | undefined; showFormat?: boolean;
}) {
  if (device.state === "restarting") return messages.deviceRestart.restarting;
  if (device.state === "connecting") return messages.reconnecting;
  if (device.state === "offline") return messages.deviceOffline;
  const latest = device.board === "pico" ? versions?.pico?.version : versions?.version;
  const version = device.firmwareVersion;
  const needsUpgrade = latest && (!version || version.localeCompare(latest, "en", { numeric: true }) < 0);
  const upgradeLabel = needsUpgrade ? messages.firmwareUpgrade(latest) : undefined;
  const format = showFormat && device.sampleRate !== undefined
    ? messages.deviceAudioFormat(device.sampleRate, device.channels ?? 1) : undefined;
  return (
    <>
      {format && <span>{format}</span>}
      <span className="shrink-0">{format && "· "}{version ? `v${version}` : messages.firmwareVersionUnknown}</span>
      {upgradeLabel && (
        <span className="device-upgrade" role="img" aria-label={upgradeLabel} title={upgradeLabel}>
          <IconCircleArrowUp size={14} aria-hidden="true" />
        </span>
      )}
    </>
  );
}

function DeviceRow({ device, versions, busy, rateBusy, transferring }: {
  device: Device;
  versions: FirmwareVersions | undefined;
  busy: boolean;
  rateBusy: boolean;
  transferring: boolean;
}) {
  const Icon = device.kind === "usb" ? IconUsb : IconBluetooth;
  const restart = messages.deviceRestart;
  const restartAction = restart.action(device.name);
  const restarting = device.state === "restarting";
  const canRestart = !transferring && device.state === "online" && device.supportsRestart;
  const canDisconnect = !transferring && device.state !== "connecting" && !restarting;
  const restartHint = restarting ? restart.restarting : device.state === "connecting" ? messages.reconnecting :
    device.state === "offline" ? restart.offline : !device.supportsRestart ? restart.unavailable : restartAction;

  return (
    <li className="py-2">
      <div className="device-row">
        <Icon size={18} className="shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold" title={device.name}>{device.name}</p>
          <p className="device-status"><DeviceStatus device={device} versions={versions} /></p>
        </div>
        {device.state === "offline" && (
          <Button type="button" size="icon" variant="ghost" aria-label={messages.reconnect(device.name)}
            title={messages.reconnect(device.name)} onClick={() => void player.reconnect(device.id)}>
            <IconRefresh aria-hidden="true" />
          </Button>
        )}
        <DeviceEditDialog device={device} busy={busy} rateBusy={rateBusy} />
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              tabIndex={canRestart ? undefined : 0} role={canRestart ? undefined : "group"}
              aria-label={canRestart ? undefined : restartAction}>
              <Button type="button" size="icon" variant="ghost" aria-label={restartAction}
                disabled={!canRestart} onClick={() => void player.restartDevice(device.id)}>
                {restarting ? <IconLoader2 className="animate-spin" aria-hidden="true" /> : <IconPower aria-hidden="true" />}
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent>{restartHint}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              tabIndex={canDisconnect ? undefined : 0}>
              <Button type="button" size="icon" variant="ghost" aria-label={messages.disconnectDevice}
                aria-description={device.name} disabled={!canDisconnect}
                onClick={() => void player.removeDevice(device.id)}>
                <IconPlugConnectedX aria-hidden="true" />
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent>{messages.disconnectDevice}</TooltipContent>
        </Tooltip>
      </div>
    </li>
  );
}

type PlayerState = ReturnType<typeof player.snapshot>;

export function DeviceControls({ state, versions }: { state: PlayerState; versions: FirmwareVersions | undefined }) {
  const connectLabelId = useId();
  const online = state.devices.filter(device => device.state === "online").length;
  const single = state.devices.length === 1 ? state.devices[0] : undefined;
  const SummaryIcon = single ? (single.kind === "usb" ? IconUsb : IconBluetooth) : IconDevices;
  const summary = state.devices.length ? messages.deviceCount(online, state.devices.length) : messages.manageDevices;
  const latest = versions?.version;
  const busy = state.phase === "playing" || state.phase === "preloading" || state.controlling;
  const rateBusy = state.controlling || state.phase === "playing" || state.phase === "paused";

  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button type="button" variant="outline" aria-label={messages.manageDevices} title={messages.manageDevices}
          aria-description={single?.name ?? summary} className={`device ${online ? "device-online" : ""}`}>
          <SummaryIcon size={16} aria-hidden="true" />
          {single ? (
            <span className="device-identity">
              <span>{single.name}</span>
              <span className="device-status"><DeviceStatus device={single} versions={versions} showFormat={state.mode !== "offline"} /></span>
            </span>
          ) : state.devices.length ? (
            <>
              <span className="device-count">{summary}</span>
              <span className="device-count-compact" aria-hidden="true">{online}/{state.devices.length}</span>
            </>
          ) : <span>{summary}</span>}
        </Button>
      </SheetTrigger>
      <SheetContent className="device-drawer" aria-describedby={undefined}>
        <header className="flex items-center justify-between gap-4">
          <SheetTitle className="text-xl font-semibold">{messages.manageDevices}</SheetTitle>
          <SheetClose asChild>
            <Button type="button" size="icon" variant="ghost" aria-label={messages.flash.close} title={messages.flash.close}>
              <IconX aria-hidden="true" />
            </Button>
          </SheetClose>
        </header>
        {state.mode !== "offline" && <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span id={connectLabelId} className="text-sm font-medium text-muted-foreground">{messages.connectMoreDevices}</span>
          <ButtonGroup className="grid min-w-0 grid-cols-[minmax(0,max-content)_minmax(0,max-content)]" aria-labelledby={connectLabelId}>
            <Button type="button" size="xs" className="connection-bluetooth-button h-auto min-h-8 whitespace-normal"
              disabled={!latest || !!state.choosing}
              onClick={() => { if (latest) void player.connect("bluetooth", latest); }}>
              {state.choosing === "bluetooth" ? <IconLoader2 className="animate-spin" aria-hidden="true" /> : <IconBluetooth aria-hidden="true" />}
              {messages.connectBluetooth}
            </Button>
            <Button type="button" size="xs" variant="outline" className="h-auto min-h-8 whitespace-normal"
              disabled={!latest || !!state.choosing}
              onClick={() => { if (latest) void player.connect("usb", latest); }}>
              {state.choosing === "usb" ? <IconLoader2 className="animate-spin" aria-hidden="true" /> : <IconUsb aria-hidden="true" />}
              {messages.connectUsb}
            </Button>
          </ButtonGroup>
        </div>}
        {state.devices.length === 0 ? <p className="text-sm text-muted-foreground">{messages.noDevices}</p> : (
          <TooltipProvider delayDuration={250}>
            <ul className="divide-y divide-border">
              {state.devices.map(device => <DeviceRow key={device.id} device={device} versions={versions}
                busy={busy} rateBusy={rateBusy}
                transferring={state.mode === "offline" && state.controlling} />)}
            </ul>
          </TooltipProvider>
        )}
      </SheetContent>
    </Sheet>
  );
}
