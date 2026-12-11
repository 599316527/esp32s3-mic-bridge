import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { IconDownload, IconFileMusic, IconLoader2, IconPlus, IconTrash } from "@tabler/icons-react";
import { ContextMenu } from "radix-ui";
import { sampleRates } from "./api";
import { Button } from "./components/ui/button";
import { Switch } from "./components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import type { Device } from "./devices";
import { feedback } from "./feedback";
import { FileName } from "./file-name";
import { formatDuration } from "./format";
import { messages } from "./i18n";
import { opusBytes, opusSeconds, supportsOfflineOpus } from "./offline-opus";
import { compressionFirmwareVersion, fitAudio, overwriteFirmwareVersion } from "./offline-transfer";
import { readAudioDuration } from "./pcm";
import type { AudioFormat } from "./pcm";
import { player } from "./player";
import type { Track } from "./player";
import { localizedMessage } from "./ui-error";

const selectClass = "h-8 rounded-md border border-input bg-background px-1.5 text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 sm:px-2";

function planTracks(tracks: readonly Track[], selected: ReadonlySet<string>, available: number, format: AudioFormat, compressed: boolean) {
  const planned = new Map<string, { track: Track; bytes: number; partial: boolean }>();
  let allocated = 0;
  for (const track of tracks) {
    if (!selected.has(track.id) || !track.duration) continue;
    const bytes = compressed ? opusBytes(track.duration, format.channels) :
      Math.round(track.duration * format.sampleRate) * format.channels * 2;
    const fit = fitAudio(bytes, available - allocated, format, compressed);
    if (!fit.payload) break;
    planned.set(track.id, { track, bytes: fit.allocated, partial: fit.payload < bytes });
    allocated += fit.allocated;
  }
  return { planned, allocated };
}

type Storage = Awaited<ReturnType<typeof player.readDeviceStorage>>;
type Transfer = { stored: number[]; queued: number[]; used: number; progress: number };

export function OfflinePage({ device, tracks, brand, controls, controlling }: {
  device: Device; tracks: readonly Track[]; brand: ReactNode; controls: ReactNode; controlling: boolean;
}) {
  const labels = messages.deviceDownload;
  const [files, setFiles] = useState(tracks);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [format, setFormat] = useState<AudioFormat>({ sampleRate: 16000, channels: 1 });
  const [append, setAppend] = useState(true);
  const [compress, setCompress] = useState(false);
  const [opusSupported, setOpusSupported] = useState<boolean>();
  const [fullTooltipOpen, setFullTooltipOpen] = useState(false);
  const [storage, setStorage] = useState<Storage>();
  const [reading, setReading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [transfer, setTransfer] = useState<Transfer>();
  const filesId = useId();
  const appendId = useId();
  const compressId = useId();
  const appendTooltipId = `${appendId}-full`;
  const picker = useRef<HTMLInputElement>(null);
  const hasShownFullTooltip = useRef(false);
  const ready = device.state === "online" && device.supportsStorage;
  const canOverwrite = !!device.firmwareVersion &&
    device.firmwareVersion.localeCompare(overwriteFirmwareVersion, "en", { numeric: true }) >= 0;
  const canCompress = !!device.firmwareVersion &&
    device.firmwareVersion.localeCompare(compressionFirmwareVersion, "en", { numeric: true }) >= 0;
  const compressionHint = !canCompress ? labels.compressionFirmware(compressionFirmwareVersion) :
    opusSupported === false ? labels.compressionBrowser : "";
  const compressed = compress && canCompress && opusSupported === true;
  const overwriteUnavailable = ready && !append && !canOverwrite;
  const capacity = storage?.capacity ?? 0;
  const baseUsed = append ? storage?.used ?? 0 : 0;
  const available = capacity - baseUsed;
  const plan = planTracks(files, selected, available, format, compressed);
  const writing = transfer !== undefined;
  const appendFull = append && ready && !reading && !writing && capacity > 0 && available === 0;
  const showFullTooltip = appendFull && fullTooltipOpen;
  const busy = !ready || reading || adding || writing || controlling;
  const canAdd = !busy && !!fitAudio(Infinity, available - plan.allocated, format, compressed).payload;

  useEffect(() => {
    let current = true;
    void Promise.all([supportsOfflineOpus(1), supportsOfflineOpus(2)]).then(results => {
      if (current) setOpusSupported(results.every(Boolean));
    });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (!appendFull) {
      setFullTooltipOpen(false);
    } else if (!hasShownFullTooltip.current) {
      hasShownFullTooltip.current = true;
      setFullTooltipOpen(true);
    }
  }, [appendFull]);

  useEffect(() => {
    const updated = new Map(tracks.map(track => [track.id, track]));
    setFiles(current => current.map(track => updated.get(track.id) ?? track));
  }, [tracks]);

  useEffect(() => {
    if (!ready) {
      setStorage(undefined);
      setReading(false);
      if (device.state === "online") feedback.toast("warning", labels.unavailable);
      return;
    }
    let current = true;
    setReading(true);
    void player.readDeviceStorage(device.id).then(space => {
      if (current) setStorage(space);
    }, error => {
      if (current) feedback.toast("error", localizedMessage(error, labels.spaceFailed));
    }).finally(() => {
      if (current) setReading(false);
    });
    return () => { current = false; };
  }, [device.id, device.state, ready, labels.spaceFailed, labels.unavailable]);

  const applySelection = (next: ReadonlySet<string>, source = files, bytes = available, audioFormat = format, useOpus = compressed) => {
    setSelected(new Set(planTracks(source, next, bytes, audioFormat, useOpus).planned.keys()));
  };

  function changeFormat(next: AudioFormat): void {
    applySelection(selected, files, available, next);
    setFormat(next);
  }

  async function addFiles(added: File[]): Promise<void> {
    if (!canAdd || !added.length) return;
    setAdding(true);
    try {
      const extra = await Promise.all(added.map(async file => ({
        id: crypto.randomUUID(), file, duration: await readAudioDuration(file),
      })));
      if (extra.some(track => track.duration === undefined)) feedback.toast("error", messages.errors.audioDecodeFailed);
      const next = [...files, ...extra];
      setFiles(next);
      applySelection(new Set([...selected, ...extra.map(track => track.id)]), next);
    } catch (error) {
      feedback.toast("error", localizedMessage(error, messages.errors.audioDecodeFailed));
    } finally {
      setAdding(false);
    }
  }

  async function download(): Promise<void> {
    if (busy || overwriteUnavailable || !storage || !plan.planned.size) return;
    const queued = [...plan.planned.values()];
    const stored = append ? storage.segments : [];
    const pending = queued.map(track => track.bytes);
    const segments = [...stored];
    const storedDuration = append ? storage.duration : 0;
    let committed = baseUsed;
    let overwriteStarted = false;
    setTransfer({ stored, queued: pending, used: baseUsed, progress: 0 });
    try {
      await player.downloadToDevice(device.id, queued.map(({ track }) => track.file), format, (space, staged, completed, duration) => {
        if (!append) overwriteStarted = true;
        if (space.used > committed) {
          segments.push(space.used - committed);
          committed = space.used;
        }
        setStorage({ ...space, segments: [...segments], duration: storedDuration === undefined ? undefined : storedDuration + duration });
        setTransfer({ stored, queued: pending, used: space.used, progress: space.used - baseUsed + staged });
        setSelected(current => {
          const next = new Set(current);
          for (const { track } of queued.slice(0, completed)) next.delete(track.id);
          return next;
        });
      }, !append, compressed);
      feedback.toast("success", labels.done);
    } catch (error) {
      const message = localizedMessage(error, labels.failed);
      if (overwriteStarted) {
        feedback.alert({ title: labels.overwriteInterrupted, message: `${message} ${labels.overwriteRecovery}` });
      } else {
        feedback.toast("error", message);
      }
      try {
        setStorage(await player.readDeviceStorage(device.id));
      } catch (spaceError) {
        console.warn(spaceError);
        setStorage(undefined);
      }
    } finally {
      setTransfer(undefined);
    }
  }

  const shownUsed = transfer?.used ?? baseUsed;
  const stored = transfer?.stored ?? (append ? storage?.segments ?? [] : []);
  const pending = transfer?.queued ?? [...plan.planned.values()].map(track => track.bytes);
  const pendingBytes = pending.reduce((total, size) => total + size, 0);
  let pendingStart = 0;
  const percent = (bytes: number) => `${Math.min(100, 100 * bytes / (capacity || 1))}%`;
  const time = (bytes: number) => formatDuration(compressed ? opusSeconds(bytes, format.channels) :
    bytes / (format.sampleRate * format.channels * 2)).padStart(5, "0");
  const compressionSwitch = <Switch id={compressId} checked={compressed} disabled={busy || !canCompress || !opusSupported}
    onCheckedChange={checked => {
      applySelection(selected, files, available, format, checked);
      setCompress(checked);
    }} />;
  const startButton = (
    <Button type="button" disabled={busy || overwriteUnavailable || !plan.planned.size}
      onClick={() => void download()}>
      {writing ? <IconLoader2 className="animate-spin" aria-hidden="true" /> : <IconDownload aria-hidden="true" />}
      {writing ? labels.working : labels.download}
    </Button>
  );

  return (
    <>
      <input ref={picker} type="file" accept="audio/*" hidden multiple onChange={event => {
        const added = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        void addFiles(added);
      }} />
      <header className="banner">
        <div className="banner-inner">
          <div className="banner-group banner-start">
            {brand}
            <Button type="button" size="sm" variant="outline" className="banner-add banner-add-main"
              aria-label={labels.add} title={labels.add} disabled={!canAdd} onClick={() => picker.current?.click()}>
              <IconPlus aria-hidden="true" /><span>{labels.add}</span>
            </Button>
          </div>
          <div className="offline-transfer-button">
            {overwriteUnavailable ? (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex cursor-not-allowed rounded-md focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      tabIndex={0}>{startButton}</span>
                  </TooltipTrigger>
                  <TooltipContent>{labels.overwriteUnavailable(overwriteFirmwareVersion)}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : startButton}
          </div>
          <div className="banner-group banner-end">{controls}</div>
        </div>
      </header>
      <main className="offline-page" aria-label={labels.offlinePlayback}>
        <div className="offline-storage">
          <label htmlFor={appendId} className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-sm font-medium">
            {labels.append}
            <TooltipProvider>
              <Tooltip open={showFullTooltip} onOpenChange={open => { if (!open) setFullTooltipOpen(false); }}>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Switch id={appendId} checked={append} disabled={adding || writing || controlling}
                      aria-describedby={showFullTooltip ? appendTooltipId : undefined} onCheckedChange={setAppend} />
                  </span>
                </TooltipTrigger>
                <TooltipContent id={appendTooltipId} align="start">{labels.appendFull}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </label>
          <div className="inline-flex flex-wrap items-center gap-2 text-sm" role="group" aria-label={labels.offlinePlayback}>
            <span className="font-medium">{labels.offlinePlayback}</span>
            <select aria-label={messages.deviceSampleRate.label} className={selectClass} value={format.sampleRate}
              disabled={busy} onChange={event => changeFormat({ ...format, sampleRate: Number(event.target.value) })}>
              {sampleRates.map(rate => <option key={rate} value={rate}>{rate / 1000} kHz</option>)}
            </select>
            <select aria-label={messages.deviceChannels.label} className={selectClass} value={format.channels}
              disabled={busy} onChange={event => changeFormat({ ...format, channels: event.target.value === "2" ? 2 : 1 })}>
              <option value={1}>{messages.deviceChannels.mono}</option>
              <option value={2}>{messages.deviceChannels.stereo}</option>
            </select>
            <label htmlFor={compressId} className="inline-flex shrink-0 cursor-pointer items-center gap-2 font-medium">
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild><span tabIndex={0}>{labels.compression}</span></TooltipTrigger>
                  <TooltipContent>{labels.compressionCodec}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
              {compressionHint ? (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild><span tabIndex={0} className="inline-flex">{compressionSwitch}</span></TooltipTrigger>
                    <TooltipContent>{compressionHint}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              ) : compressionSwitch}
            </label>
          </div>
          <div className="min-w-0 grow basis-40">
            <div className="flex h-3 overflow-hidden rounded-full bg-muted" role={writing ? "progressbar" : undefined}
              aria-label={writing ? labels.working : undefined}
              aria-valuenow={transfer ? Math.min(100, Math.round(100 * transfer.progress / pendingBytes)) : undefined}>
              {stored.map((size, i) => <span key={i} className="offline-segment bg-foreground/65" style={{ width: percent(size) }} />)}
              {pending.map((size, i) => {
                const written = transfer ? Math.max(0, Math.min(size, transfer.progress - pendingStart)) : 0;
                pendingStart += size;
                return <span key={i} className="offline-segment bg-primary/35" style={{ width: percent(size) }}>
                  <span className="block h-full bg-primary" style={{ width: `${100 * written / size}%` }} />
                </span>;
              })}
            </div>
            <div className="mt-1 flex flex-wrap justify-between gap-x-3 text-xs tabular-nums text-muted-foreground">
              <span>{labels.used} {storage?.duration !== undefined ? formatDuration(append || transfer ? storage.duration : 0).padStart(5, "0") :
                time(shownUsed)}</span>
              <span>{labels.free} {time(fitAudio(Infinity, capacity - shownUsed, format, compressed).payload)}</span>
            </div>
          </div>
        </div>
        {adding && <p role="status" className="text-sm text-muted-foreground">{labels.reading}</p>}
        <ul className="grid min-h-0 flex-1 grid-cols-2 content-start gap-3 overflow-auto sm:grid-cols-3 lg:grid-cols-5">
          {files.map(track => {
            const queued = plan.planned.get(track.id);
            const checked = writing ? selected.has(track.id) : !!queued;
            const nameId = `${filesId}-${track.id}`;
            return <ContextMenu.Root key={track.id}>
              <ContextMenu.Trigger asChild disabled={writing || adding}>
                <li className="min-w-0">
                  <label className="flex h-full min-w-0 cursor-pointer flex-col items-center gap-2 rounded-lg p-3 text-center text-sm has-checked:bg-primary/10 has-focus-visible:ring-2 has-focus-visible:ring-ring/50 has-focus-visible:ring-inset has-disabled:cursor-not-allowed has-disabled:opacity-60">
                    <span className="relative shrink-0">
                      <IconFileMusic className="size-12 text-muted-foreground" aria-hidden="true" />
                      <input type="checkbox" checked={checked} aria-labelledby={nameId}
                        aria-describedby={queued?.partial ? `${nameId}-partial` : undefined}
                        className="absolute -top-1 left-1/2 size-4 -translate-x-1/2 cursor-inherit accent-primary"
                        disabled={busy || !track.duration || (!checked && !canAdd)} onChange={event => {
                          const next = new Set(selected);
                          if (event.target.checked) next.add(track.id);
                          else next.delete(track.id);
                          applySelection(next);
                        }} />
                    </span>
                    <span className="block w-full min-w-0">
                      <FileName id={nameId} name={track.file.name} />
                      <span className="block text-xs tabular-nums text-muted-foreground">
                        {track.duration === undefined ? "—" : formatDuration(track.duration)}
                      </span>
                    </span>
                    {queued?.partial && <span id={`${nameId}-partial`} className="text-xs text-muted-foreground">{labels.partial}</span>}
                  </label>
                </li>
              </ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Content className="z-50 min-w-32 rounded-md border bg-popover p-1 text-popover-foreground shadow-md">
                  <ContextMenu.Item className="flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-destructive outline-none focus:bg-destructive/10"
                    onSelect={() => {
                      const next = files.filter(file => file.id !== track.id);
                      setFiles(next);
                      applySelection(selected, next);
                    }}>
                    <IconTrash className="size-4" aria-hidden="true" />{messages.deleteAudio}
                  </ContextMenu.Item>
                </ContextMenu.Content>
              </ContextMenu.Portal>
            </ContextMenu.Root>;
          })}
        </ul>
      </main>
    </>
  );
}
