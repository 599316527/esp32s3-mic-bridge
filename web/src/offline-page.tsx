import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { IconArrowBackUp, IconDownload, IconLoader2, IconPlus, IconTrash } from "@tabler/icons-react";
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
import { compressionFirmwareVersion, deleteFirmwareVersion, fileNameFirmwareVersion, fitAudio } from "./offline-transfer";
import type { StorageSegment } from "./offline-transfer";
import { readAudioDuration } from "./pcm";
import type { AudioFormat } from "./pcm";
import { player } from "./player";
import type { Track } from "./player";
import { readOfflinePreferences, saveOfflinePreferences } from "./preferences";
import type { OfflinePreferences } from "./preferences";
import { localizedMessage } from "./ui-error";

const selectClass = "h-8 rounded-md border px-1.5 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50 sm:px-2";

function audioSeconds(bytes: number, format: AudioFormat, compressed: boolean): number {
  return compressed ? opusSeconds(bytes, format.channels) : bytes / (format.sampleRate * format.channels * 2);
}

const storageTime = (seconds: number) => formatDuration(seconds).padStart(5, "0");

type FileSettings = AudioFormat & { compress: boolean; storeNames: boolean };
type FileOverrides = OfflinePreferences["files"];
type PlannedTrack = { track: Track; settings: FileSettings; bytes: number; duration: number; partial: boolean };

function AudioSettingsCells({ settings, disabled, compressionHint, namesUnavailable, onChange }: {
  settings?: FileSettings;
  disabled: boolean;
  compressionHint: string;
  namesUnavailable: boolean;
  onChange: (changes: Partial<FileSettings>) => void;
}) {
  const labels = messages.deviceDownload;
  return <>
    <td>
      <select aria-label={labels.sampleRate} className={selectClass} value={settings?.sampleRate ?? ""} disabled={disabled}
        onChange={event => onChange({ sampleRate: Number(event.target.value) })}>
        {!settings && <option value="" disabled>{labels.sampleRate}</option>}
        {sampleRates.map(rate => <option key={rate} value={rate}>{rate / 1000} kHz</option>)}
      </select>
    </td>
    <td>
      <select aria-label={labels.channels} className={selectClass} value={settings?.channels ?? ""} disabled={disabled}
        onChange={event => onChange({ channels: event.target.value === "2" ? 2 : 1 })}>
        {!settings && <option value="" disabled>{labels.channels}</option>}
        <option value={1}>{messages.deviceChannels.mono}</option>
        <option value={2}>{messages.deviceChannels.stereo}</option>
      </select>
    </td>
    <td title={compressionHint || undefined}>
      {settings ? (
        <Switch aria-label={labels.compression} checked={settings.compress} disabled={disabled || !!compressionHint}
          onCheckedChange={compress => onChange({ compress })} />
      ) : (
        <select aria-label={labels.compression} className={selectClass} value="" disabled={disabled || !!compressionHint}
          onChange={event => onChange({ compress: event.target.value === "opus" })}>
          <option value="" disabled>{labels.compression}</option>
          <option value="pcm">PCM16</option>
          <option value="opus">Opus</option>
        </select>
      )}
    </td>
    <td title={namesUnavailable ? labels.storeNamesFirmware(fileNameFirmwareVersion) : undefined}>
      {settings ? (
        <Switch aria-label={labels.storeNames} checked={settings.storeNames} disabled={disabled || namesUnavailable}
          onCheckedChange={storeNames => onChange({ storeNames })} />
      ) : (
        <select aria-label={labels.storeNames} className={selectClass} value="" disabled={disabled || namesUnavailable}
          onChange={event => onChange({ storeNames: event.target.value === "on" })}>
          <option value="" disabled>{labels.storeNames}</option>
          <option value="on">{labels.on}</option>
          <option value="off">{labels.off}</option>
        </select>
      )}
    </td>
  </>;
}

function AudioRow({ disabled, deleteHint, pendingDelete = false, initialHint, onDelete, children }: {
  disabled: boolean; deleteHint?: string; pendingDelete?: boolean;
  initialHint?: { message: string; dismiss: () => void } | undefined; onDelete: () => void; children: ReactNode;
}) {
  const ActionIcon = pendingDelete ? IconArrowBackUp : IconTrash;
  const actionLabel = deleteHint ?? (pendingDelete ? messages.deviceDownload.undoDelete : messages.deleteAudio);
  return (
    <tr>
      {children}
      <td className="offline-row-action">
        <Tooltip defaultOpen={!!initialHint} onOpenChange={open => { if (!open) initialHint?.dismiss(); }}>
          <TooltipTrigger asChild>
            <span className="inline-flex rounded-md" tabIndex={disabled || !!deleteHint ? 0 : undefined}>
              <Button type="button" size="icon" variant="ghost" aria-label={actionLabel} disabled={disabled || !!deleteHint}
                onClick={onDelete}>
                <ActionIcon aria-hidden="true" />
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent>{initialHint?.message ?? actionLabel}</TooltipContent>
        </Tooltip>
      </td>
    </tr>
  );
}

function planTracks(tracks: readonly Track[], selected: ReadonlySet<string>, available: number, settingsFor: (id: string) => FileSettings) {
  const tracksById = new Map(tracks.map(track => [track.id, track]));
  const planned = new Map<string, PlannedTrack>();
  let allocated = 0;
  for (const id of selected) {
    const track = tracksById.get(id);
    if (!track?.duration) continue;
    const settings = settingsFor(id);
    const { compress: compressed } = settings;
    const format = settings;
    const bytes = compressed ? opusBytes(track.duration, format.channels) :
      Math.round(track.duration * format.sampleRate) * format.channels * 2;
    const fit = fitAudio(bytes, available - allocated, format, compressed);
    if (!fit.payload) break;
    const partial = fit.payload < bytes;
    const duration = partial ? Math.min(track.duration, audioSeconds(fit.payload, format, compressed)) : track.duration;
    planned.set(track.id, { track, settings, bytes: fit.allocated, duration, partial });
    allocated += fit.allocated;
  }
  return { planned, allocated };
}

type Storage = Awaited<ReturnType<typeof player.readDeviceStorage>>;
type Transfer = { stored: StorageSegment[]; queued: PlannedTrack[]; completed: number; staged: number; progress: number };
type PendingDeletes = { revision: number; offsets: ReadonlySet<number> };

export function OfflinePage({ device, tracks, brand, controls, controlling }: {
  device: Device; tracks: readonly Track[]; brand: ReactNode; controls: ReactNode; controlling: boolean;
}) {
  const labels = messages.deviceDownload;
  const [files, setFiles] = useState(tracks);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [deletes, setDeletes] = useState<PendingDeletes>();
  const [showInitialStorageHint, setShowInitialStorageHint] = useState<boolean>();
  const [preferences, setPreferences] = useState(readOfflinePreferences);
  const [fileSettings, setFileSettings] = useState(() => preferences.files);
  const defaultFormat: AudioFormat = {
    sampleRate: preferences.format?.sampleRate ?? device.sampleRate ?? sampleRates[0],
    channels: preferences.format?.channels ?? device.channels ?? 1,
  };
  const [opusSupported, setOpusSupported] = useState<boolean>();
  const [storage, setStorage] = useState<Storage>();
  const [reading, setReading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [transfer, setTransfer] = useState<Transfer>();
  const filesId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const ready = device.state === "online" && device.supportsStorage;
  const canCompress = !!device.firmwareVersion &&
    device.firmwareVersion.localeCompare(compressionFirmwareVersion, "en", { numeric: true }) >= 0;
  const canStoreNames = !!device.firmwareVersion &&
    device.firmwareVersion.localeCompare(fileNameFirmwareVersion, "en", { numeric: true }) >= 0;
  const compressionHint = !canCompress ? labels.compressionFirmware(compressionFirmwareVersion) :
    opusSupported === true ? "" : labels.compressionBrowser;
  const compressionSupported = canCompress && opusSupported === true;
  function settingsFor(id: string, overrides: FileOverrides = fileSettings): FileSettings {
    const custom = overrides[id];
    return {
      sampleRate: custom?.sampleRate ?? defaultFormat.sampleRate,
      channels: custom?.channels ?? defaultFormat.channels,
      compress: compressionSupported && (custom?.compress ?? preferences.compress),
      storeNames: canStoreNames && (custom?.storeNames ?? preferences.storeNames),
    };
  }
  const pendingDeletes = deletes?.revision === storage?.revision ? deletes : undefined;
  const retained = storage?.segments.filter(segment => !pendingDeletes?.offsets.has(segment.offset)) ?? [];
  const capacity = storage?.capacity ?? 0;
  const baseUsed = retained.reduce((total, segment) => total + segment.bytes, 0);
  const available = capacity - baseUsed;
  const plan = planTracks(files, selected, available, settingsFor);
  const writing = transfer !== undefined;
  const busy = !ready || reading || adding || writing || controlling;
  const canSelectAnother = available > plan.allocated;
  const canDeleteStored = storage?.revision !== undefined;

  useEffect(() => {
    let current = true;
    void Promise.all([supportsOfflineOpus(1), supportsOfflineOpus(2)]).then(results => {
      if (current) setOpusSupported(results.every(Boolean));
    });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    const updated = new Map(tracks.map(track => [track.id, track]));
    setFiles(current => current.map(track => updated.get(track.id) ?? track));
  }, [tracks]);

  useEffect(() => {
    if (!ready) {
      setDeletes(undefined);
      setStorage(undefined);
      setReading(false);
      if (device.state === "online") feedback.toast("warning", labels.unavailable);
      return;
    }
    let current = true;
    setReading(true);
    void player.readDeviceStorage(device.id).then(space => {
      if (!current) return;
      setShowInitialStorageHint(shown => shown ??
        (space.revision !== undefined && space.used === space.capacity && space.segments.length > 0));
      setStorage(space);
    }, error => {
      if (current) feedback.toast("error", localizedMessage(error, labels.spaceFailed));
    }).finally(() => {
      if (current) setReading(false);
    });
    return () => { current = false; };
  }, [device.id, device.state, ready, labels.spaceFailed, labels.unavailable]);

  const applySelection = (next: ReadonlySet<string>, source = files, overrides = fileSettings) => {
    setSelected(new Set(planTracks(source, next, available, id => settingsFor(id, overrides)).planned.keys()));
  };

  function updatePreferences(changes: Partial<OfflinePreferences>): void {
    const next = { ...preferences, ...changes };
    setPreferences(next);
    saveOfflinePreferences(next);
  }

  function changeSettings(ids: readonly string[], changes: Partial<FileSettings>): void {
    const next = { ...fileSettings };
    const saved = { ...preferences.files };
    const savedIds = new Set(tracks.map(track => track.id));
    for (const id of ids) {
      next[id] = { ...next[id], ...changes };
      if (savedIds.has(id)) saved[id] = next[id];
    }
    setFileSettings(next);
    updatePreferences({ files: saved });
    applySelection(selected, files, next);
  }

  async function refreshStorage(): Promise<Storage | undefined> {
    try {
      const updated = await player.readDeviceStorage(device.id);
      setStorage(updated);
      return updated;
    } catch (error) {
      setStorage(undefined);
      feedback.toast("error", localizedMessage(error, labels.spaceFailed));
    }
  }

  function removeLocal(ids: readonly string[]): void {
    const removed = new Set(ids);
    const next = files.filter(file => !removed.has(file.id));
    setFiles(next);
    applySelection(selected, next);
  }

  function removeFiles(ids: readonly string[], offsets: readonly number[]): void {
    if (busy) return;
    if (ids.length) removeLocal(ids);
    if (!offsets.length) return;
    const revision = storage?.revision;
    if (revision === undefined) {
      feedback.toast("warning", labels.deleteFirmware(deleteFirmwareVersion));
      return;
    }
    setDeletes({ revision, offsets: new Set([...(pendingDeletes?.offsets ?? []), ...offsets]) });
  }

  function undoDelete(offset: number): void {
    if (!pendingDeletes) return;
    const offsets = new Set(pendingDeletes.offsets);
    offsets.delete(offset);
    setDeletes(offsets.size ? { ...pendingDeletes, offsets } : undefined);
  }

  async function addFiles(added: File[]): Promise<void> {
    if (busy || !added.length) return;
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
    if (busy || !storage || (!plan.planned.size && !pendingDeletes)) return;
    const queued = [...plan.planned.values()];
    const segments = [...retained];
    const remaining = new Set(pendingDeletes?.offsets);
    let expectedRevision = pendingDeletes?.revision;
    let completed = 0;
    let written = 0;
    setTransfer({ stored: [...segments], queued, completed, staged: 0, progress: 0 });
    try {
      await player.syncDeviceAudio(device.id, queued.map(({ track, settings }) => ({
        file: track.file, format: settings, compressed: settings.compress, storeNames: settings.storeNames,
      })), (staged, segment) => {
        if (segment) {
          segments.push(segment);
          ++completed;
          written += segment.bytes;
        }
        setTransfer({ stored: [...segments], queued, completed, staged,
          progress: Math.min(100, Math.round(100 * (written + staged) / plan.allocated)) });
      }, pendingDeletes && {
        offsets: [...pendingDeletes.offsets], revision: pendingDeletes.revision,
        onDeleted: offset => {
          remaining.delete(offset);
          expectedRevision = pendingDeletes.revision + pendingDeletes.offsets.size - remaining.size;
        },
      });
      feedback.toast("success", queued.length ? labels.done : labels.deleteDone);
    } catch (error) {
      feedback.toast("error", localizedMessage(error, labels.failed));
    } finally {
      const fresh = await refreshStorage();
      setDeletes(remaining.size && expectedRevision !== undefined && fresh?.revision === expectedRevision
        ? { revision: expectedRevision, offsets: remaining } : undefined);
      if (completed) {
        setSelected(current => {
          const next = new Set(current);
          for (const { track } of queued.slice(0, completed)) next.delete(track.id);
          return next;
        });
      }
      setTransfer(undefined);
    }
  }

  function startTransfer(): void {
    if (!pendingDeletes) {
      void download();
      return;
    }
    feedback.alert({
      title: labels.download,
      message: labels.deleteOnTransfer(pendingDeletes.offsets.size),
      action: { label: labels.download, run: () => void download() },
    });
  }

  const stored = transfer?.stored ?? retained;
  const pending = transfer ? transfer.queued.slice(transfer.completed) : [...plan.planned.values()];
  const storedBytes = stored.reduce((total, segment) => total + segment.bytes, 0);
  const pendingBytes = pending.reduce((total, segment) => total + segment.bytes, 0);
  const usedDuration = stored.reduce((total, segment) => total +
    (segment.duration ?? audioSeconds(segment.bytes, defaultFormat, false)), 0);
  const pendingDuration = pending.reduce((total, segment) => total + segment.duration, 0);
  const referenceFormat = pending[0]?.settings ?? defaultFormat;
  const referenceCompressed = pending[0]?.settings.compress ?? (compressionSupported && preferences.compress);
  const freePayload = fitAudio(Infinity, capacity - storedBytes - pendingBytes, referenceFormat, referenceCompressed).payload;
  const storageBlocks = [
    ...stored.map(({ bytes, offset }) => ({
      key: offset, bytes, pending: false, staged: 0,
    })),
    ...pending.map(({ bytes, track }, i) => ({
      key: track.id, bytes, pending: true, staged: i === 0 ? transfer?.staged ?? 0 : 0,
    })),
  ];
  const percent = (bytes: number) => `${Math.min(100, 100 * bytes / (capacity || 1))}%`;
  const selectedIds = [...plan.planned.keys()];
  const selectedCount = selectedIds.length;
  const startButton = (
    <Button type="button" disabled={busy || !storage || (!plan.planned.size && !pendingDeletes)} onClick={startTransfer}>
      {writing ? <IconLoader2 className="animate-spin" aria-hidden="true" /> : <IconDownload aria-hidden="true" />}
      {transfer ? (transfer.queued.length ? labels.working : labels.deleting) : labels.download}
    </Button>
  );

  return (
    <>
      <input ref={picker} type="file" accept="audio/*" hidden multiple onChange={event => {
        const added = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        void addFiles(added);
      }} />
      <header className="banner offline-banner">
        <div className="banner-inner">
          <div className="banner-group banner-start">
            {brand}
            <Button type="button" size="sm" variant="outline" className="banner-add banner-add-main"
              aria-label={labels.add} title={labels.add} disabled={busy} onClick={() => picker.current?.click()}>
              <IconPlus aria-hidden="true" /><span>{labels.add}</span>
            </Button>
          </div>
          <div className="offline-transfer-button">{startButton}</div>
          <div className="banner-group banner-end">{controls}</div>
        </div>
      </header>
      <main className="offline-page" aria-label={labels.offlinePlayback}>
        <div className="offline-storage">
          {!!transfer?.queued.length && <span className="sr-only" role="progressbar" aria-label={labels.working} aria-valuenow={transfer.progress} />}
          <div className="flex h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
            {storageBlocks.map(({ key, bytes, pending, staged }) => (
              <span key={key} className={`offline-segment ${pending ? "bg-primary/35" : "bg-foreground/65"}`}
                style={{ width: percent(bytes) }}>
                {staged > 0 && <span className="block h-full bg-primary"
                  style={{ width: `${Math.min(100, 100 * staged / bytes)}%` }} />}
              </span>
            ))}
          </div>
          <div className="mt-1 flex flex-wrap justify-between gap-x-3 text-xs tabular-nums text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-foreground/65" aria-hidden="true" />
              {pendingDeletes ? labels.retained : labels.used} {storageTime(usedDuration)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-primary/35" aria-hidden="true" />
              {labels.toWrite} {storageTime(pendingDuration)}
            </span>
            <span>{labels.free} {storageTime(audioSeconds(freePayload, referenceFormat, referenceCompressed))}</span>
          </div>
        </div>
        {adding && <p role="status" className="text-sm text-muted-foreground">{labels.reading}</p>}
        <p className="text-sm text-muted-foreground">{labels.formatChange}</p>
        <div className="offline-table-scroll min-h-0 overflow-auto rounded-xl border">
          <TooltipProvider>
          <table className="offline-table w-full min-w-[856px] table-fixed text-sm" aria-label={labels.offlinePlayback}>
            <colgroup>
              <col className="w-10" />
              <col />
              <col className="w-20" />
              <col className="w-32" />
              <col className="w-28" />
              <col className="w-28" />
              <col className="w-36" />
              <col className="w-12" />
            </colgroup>
            <thead className="sticky top-0 z-10">
              <tr className="offline-table-actions">
                <td colSpan={3}>
                  <div className="flex items-center gap-2">
                    <span className="font-medium tabular-nums">{labels.selectedFiles(selectedCount)}</span>
                    <Button type="button" size="sm" variant="ghost" disabled={busy || selectedCount === 0}
                      onClick={() => removeFiles(selectedIds, [])}>
                      <IconTrash aria-hidden="true" />{labels.deleteSelected}
                    </Button>
                  </div>
                </td>
                <AudioSettingsCells disabled={busy || !selectedIds.length} compressionHint={compressionHint}
                  namesUnavailable={!canStoreNames} onChange={changes => changeSettings(selectedIds, changes)} />
                <td />
              </tr>
              <tr>
                <th />
                <th scope="col">{labels.fileName}</th>
                <th scope="col">{labels.duration}</th>
                <th scope="col">{labels.sampleRate}</th>
                <th scope="col">{labels.channels}</th>
                <th scope="col" title={labels.compressionCodec}>{labels.compression}</th>
                <th scope="col">{labels.storeNames}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {storage?.segments.map(({ offset, name, duration, format, compressed }, i) => {
                const nameId = `${filesId}-stored-${offset}`;
                const marked = pendingDeletes?.offsets.has(offset) ?? false;
                return <AudioRow key={offset} disabled={busy} pendingDelete={marked}
                  initialHint={i === 0 && showInitialStorageHint ? {
                    message: labels.storageFullDeleteHint, dismiss: () => setShowInitialStorageHint(false),
                  } : undefined}
                  {...(!canDeleteStored ? { deleteHint: labels.deleteFirmware(deleteFirmwareVersion) } : {})}
                  onDelete={() => marked ? undoDelete(offset) : removeFiles([], [offset])}>
                  <td />
                  <td>
                    <div className="flex items-center gap-2">
                      <FileName id={nameId} name={name ?? labels.storedAudio(i + 1)}
                        className={marked ? "font-medium line-through text-muted-foreground" : "font-medium"} />
                      <span className="offline-device-tag shrink-0 rounded-full px-2 py-0.5 text-xs">{labels.onDevice}</span>
                      {marked && <span className="sr-only">{labels.pendingDelete}</span>}
                    </div>
                  </td>
                  <td className="tabular-nums text-muted-foreground">{duration === undefined ? "—" : formatDuration(duration)}</td>
                  <td className="tabular-nums">{format ? `${format.sampleRate / 1000} kHz` : "—"}</td>
                  <td>{format ? format.channels === 1 ? messages.deviceChannels.mono : messages.deviceChannels.stereo : "—"}</td>
                  <td>{compressed === undefined ? "—" : compressed ? "Opus" : "PCM16"}</td>
                  <td>{name ? labels.on : labels.off}</td>
                </AudioRow>;
              })}
              {files.map(track => {
                const queued = plan.planned.get(track.id);
                const checked = writing ? selected.has(track.id) : !!queued;
                const nameId = `${filesId}-${track.id}`;
                return <AudioRow key={track.id} disabled={busy} onDelete={() => removeFiles([track.id], [])}>
                  <td>
                    <input type="checkbox" className="size-4" checked={checked} aria-labelledby={nameId}
                      aria-describedby={queued?.partial ? `${nameId}-partial` : undefined}
                      disabled={busy || !track.duration || (!checked && !canSelectAnother)} onChange={event => {
                        const next = new Set(selected);
                        if (event.target.checked) next.add(track.id);
                        else next.delete(track.id);
                        applySelection(next);
                      }} />
                  </td>
                  <td>
                    <FileName id={nameId} name={track.file.name} className="font-medium" />
                    {queued?.partial && <p id={`${nameId}-partial`} className="text-xs whitespace-normal text-muted-foreground">{labels.partial}</p>}
                  </td>
                  <td className="tabular-nums text-muted-foreground">{track.duration === undefined ? "—" : formatDuration(track.duration)}</td>
                  <AudioSettingsCells settings={settingsFor(track.id)} disabled={busy} compressionHint={compressionHint}
                    namesUnavailable={!canStoreNames} onChange={changes => changeSettings([track.id], changes)} />
                </AudioRow>;
              })}
            </tbody>
          </table>
          </TooltipProvider>
        </div>
      </main>
    </>
  );
}
