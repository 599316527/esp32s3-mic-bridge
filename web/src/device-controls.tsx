import { useId, useState } from "react";
import type { FormEvent } from "react";
import {
  IconBluetooth, IconCircleArrowUp, IconDevices, IconLoader2, IconPencil, IconPower, IconRefresh, IconTrash, IconUsb, IconX,
} from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { ButtonGroup } from "./components/ui/button-group";
import { Input } from "./components/ui/input";
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from "./components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { deviceNamePrefix, deviceSuffixMax, validDeviceSuffix } from "./device-name";
import type { Device } from "./devices";
import type { FirmwareVersions } from "./firmware-version";
import { messages } from "./i18n";
import { player } from "./player";
import { localizedMessage } from "./ui-error";

function DeviceStatus({ device, versions }: { device: Device; versions: FirmwareVersions | undefined }) {
  if (device.state === "restarting") return messages.deviceRestart.restarting;
  if (device.state === "connecting") return messages.reconnecting;
  if (device.state === "offline") return messages.deviceOffline;
  const latest = device.board === "pico" ? versions?.pico?.version : versions?.version;
  const version = device.firmwareVersion;
  const needsUpgrade = latest && (!version || version.localeCompare(latest, "en", { numeric: true }) < 0);
  const upgradeLabel = needsUpgrade ? messages.firmwareUpgrade(latest) : undefined;
  return (
    <>
      {device.sampleRate !== undefined && <span>{messages.deviceAudioFormat(device.sampleRate)}</span>}
      <span className="shrink-0">· {version ? `v${version}` : messages.firmwareVersionUnknown}</span>
      {upgradeLabel && (
        <span className="device-upgrade" role="img" aria-label={upgradeLabel} title={upgradeLabel}>
          <IconCircleArrowUp size={14} aria-hidden="true" />
        </span>
      )}
    </>
  );
}

function DeviceRow({ device, versions, issue, busy }: {
  device: Device;
  versions: FirmwareVersions | undefined;
  issue: string | undefined;
  busy: boolean;
}) {
  const [suffix, setSuffix] = useState<string>();
  const [composingSuffix, setComposingSuffix] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();
  const Icon = device.kind === "usb" ? IconUsb : IconBluetooth;
  const rename = messages.deviceRename;
  const renameAction = rename.action(device.name);
  const restart = messages.deviceRestart;
  const restartAction = restart.action(device.name);
  const restarting = device.state === "restarting";
  const canRestart = device.state === "online" && device.supportsRestart && !saving;
  const restartHint = restarting ? restart.restarting : device.state === "connecting" ? messages.reconnecting :
    device.state === "offline" ? restart.offline : !device.supportsRestart ? restart.unavailable : restartAction;
  const allowed = device.state === "online" && device.suffix !== undefined && !busy;
  const canSave = allowed && !saving && composingSuffix === undefined && !!suffix && suffix !== device.suffix;
  const renameDisabledReason = restarting ? restart.restarting : device.state === "connecting" ? messages.reconnecting :
    device.state === "offline" ? rename.offline : device.suffix === undefined ? rename.unavailable :
      busy ? rename.busy : suffix !== undefined ? rename.editing : undefined;
  const renameButton = (
    <Button type="button" size="icon" variant="ghost" aria-label={renameAction}
      disabled={!!renameDisabledReason} onClick={() => {
        setSaved(false);
        setError("");
        setComposingSuffix(undefined);
        setSuffix(device.suffix);
      }}>
      <IconPencil aria-hidden="true" />
    </Button>
  );

  function updateSuffix(value: string): void {
    if (value !== "" && !validDeviceSuffix(value)) {
      setError(rename.invalid);
      return;
    }
    setSuffix(value);
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSave || !suffix) return;
    setSaving(true);
    setError("");
    try {
      await player.renameDevice(device.id, suffix);
      setSuffix(undefined);
      setSaved(true);
    } catch (cause) {
      setError(localizedMessage(cause, rename.failed));
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="py-2">
      <div className="device-row">
        <Icon size={18} className="shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold" title={device.name}>{device.name}</p>
          <p className="device-status"><DeviceStatus device={device} versions={versions} /></p>
          {issue && <p className="mt-1 text-xs text-destructive" role="alert">{issue}</p>}
        </div>
        {device.state === "offline" && (
          <Button type="button" size="icon" variant="ghost" aria-label={messages.reconnect(device.name)}
            title={messages.reconnect(device.name)} onClick={() => void player.reconnect(device.id)}>
            <IconRefresh aria-hidden="true" />
          </Button>
        )}
        <Tooltip>
          {renameDisabledReason ? (
            <TooltipTrigger asChild>
              <span tabIndex={0} role="group" aria-label={renameAction}
                className="inline-flex shrink-0 cursor-not-allowed rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
                {renameButton}
              </span>
            </TooltipTrigger>
          ) : <TooltipTrigger asChild>{renameButton}</TooltipTrigger>}
          <TooltipContent>{(renameDisabledReason ?? renameAction).replace(/[.。]$/, "")}</TooltipContent>
        </Tooltip>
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
        <Button type="button" size="icon" variant="ghost" aria-label={messages.removeDevice(device.name)}
          title={messages.removeDevice(device.name)} disabled={device.state === "connecting" || restarting || saving}
          onClick={() => void player.removeDevice(device.id)}>
          <IconTrash aria-hidden="true" />
        </Button>
      </div>
      {suffix !== undefined && (
        <form className="device-rename" onSubmit={event => void save(event)}>
          <div className="device-rename-input">
            <span aria-hidden="true">{deviceNamePrefix}</span>
            <Input type="text" aria-label={rename.suffix} aria-invalid={!!error}
              aria-describedby={error ? errorId : undefined} autoFocus
              autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={deviceSuffixMax}
              value={composingSuffix ?? suffix} disabled={saving || !allowed}
              onCompositionStart={event => setComposingSuffix(event.currentTarget.value)}
              onCompositionEnd={event => {
                setComposingSuffix(undefined);
                updateSuffix(event.currentTarget.value);
              }}
              onChange={event => {
                const { value } = event.currentTarget;
                if (composingSuffix !== undefined) setComposingSuffix(value);
                else updateSuffix(value);
              }} />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={saving} onClick={() => setSuffix(undefined)}>{rename.cancel}</Button>
            <Button type="submit" disabled={!canSave}>{rename.save}</Button>
          </div>
          {error && <p id={errorId} className="text-sm text-destructive" role="alert">{error}</p>}
        </form>
      )}
      {saved && <p className="mt-1 text-xs text-muted-foreground" role="status">{device.board === "esp32s3" ? rename.savedBluetooth : rename.saved}</p>}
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

  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button type="button" variant="outline" aria-label={messages.manageDevices} title={messages.manageDevices}
          aria-description={single?.name ?? summary} className={`device ${online ? "device-online" : ""}`}>
          <SummaryIcon size={16} aria-hidden="true" />
          {single ? (
            <span className="device-identity">
              <span>{single.name}</span>
              <span className="device-status"><DeviceStatus device={single} versions={versions} /></span>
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
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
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
        </div>
        {state.connectionError && !state.devices.some(device => device.error === state.connectionError) &&
          <p className="text-sm text-destructive" role="alert">{state.connectionError}</p>}
        {state.devices.length === 0 ? <p className="text-sm text-muted-foreground">{messages.noDevices}</p> : (
          <TooltipProvider delayDuration={250}>
            <ul className="divide-y divide-border">
              {state.devices.map(device => <DeviceRow key={device.id} device={device} versions={versions}
                issue={device.error || state.streamErrors.get(device.id)} busy={busy} />)}
            </ul>
          </TooltipProvider>
        )}
      </SheetContent>
    </Sheet>
  );
}
