import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { Toast } from "radix-ui";
import {
  closestCenter, DndContext, KeyboardSensor, pointerWithin, PointerSensor, useSensor, useSensors,
} from "@dnd-kit/core";
import type { CollisionDetection } from "@dnd-kit/core";
import {
  SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  IconAlertTriangle, IconBluetooth, IconBluetoothOff, IconBrandGithub, IconBroadcast, IconChevronDown, IconCircleArrowUp,
  IconGripVertical, IconLoader2, IconPlayerPauseFilled, IconPlayerStopFilled, IconPlugOff,
  IconPlus, IconTrash, IconUsb,
} from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";
import { FirmwareButton } from "./firmware-dialog";
import { readBundledFirmwareVersions, type FirmwareVersions } from "./firmware-version";
import { HelpAccordion } from "./help-accordion";
import { language, messages } from "./i18n";
import { player } from "./player";
import type { Track } from "./player";
import { SettingsButton } from "./settings-button";
import { Waveform } from "./waveform";

type PlayerState = ReturnType<typeof player.snapshot>;
const detectTrack: CollisionDetection = args => args.pointerCoordinates ? pointerWithin(args) : closestCenter(args);
const storageUnits = [[1e9, "GB"], [1e6, "MB"], [1e3, "KB"]] as const;
const storageNumber = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });

function Brand({ intro }: { intro?: string }) {
  return (
    <div className="brand">
      <div className="brand-logo">
        <img src="/logo.svg" width="36" height="36" alt="" />
      </div>
      <div>
        <h1>MicBridge</h1>
        {intro && <span className="brand-intro">{intro}</span>}
      </div>
    </div>
  );
}

function formatDuration(duration: number): string {
  const seconds = Math.floor(duration);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function formatStorage(bytes: number): string {
  const [scale, unit] = storageUnits.find(([threshold]) => bytes >= threshold) ?? [1, "B"];
  return `${storageNumber.format(bytes / scale)} ${unit}`;
}

function TrackRow({ track, state }: { track: Track; state: PlayerState }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: track.id });
  const current = state.currentId === track.id;
  const waveform = current ? state.waveform : undefined;
  const duration = track.duration === undefined ? "—" : formatDuration(track.duration);
  return (
    <li
      ref={setNodeRef} className="track-row"
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-dragging={isDragging || undefined}
      aria-current={current || undefined}
    >
      <Button
        type="button" size="icon" variant="ghost" className="drag-handle"
        ref={setActivatorNodeRef} {...attributes} {...listeners}
        aria-label={messages.reorderTrack(track.file.name)}
      >
        <IconGripVertical aria-hidden="true" />
      </Button>
      <span className="track-name" title={track.file.name}>{track.file.name}</span>
      <span className="track-duration">
        {waveform && (
          <>
            <span className="sr-only">{messages.playedTime} </span>
            {formatDuration((state.status?.played ?? 0) / (state.sampleRate * 2))}
            {" / "}
            <span className="sr-only">{messages.loadedTime} </span>
            {formatDuration((state.status?.received ?? 0) / (state.sampleRate * 2))}
            {" / "}
            <span className="sr-only">{messages.totalTime} </span>
          </>
        )}
        {duration}
      </span>
      <Button
        type="button" size="icon-sm" variant="ghost" className="track-delete"
        aria-label={messages.deleteTrack(track.file.name)} title={messages.deleteAudio} disabled={state.controlling}
        onClick={() => void player.removeTracks(track.id)}
      >
        <IconTrash aria-hidden="true" />
      </Button>
      {waveform && <Waveform levels={waveform} status={state.status} />}
    </li>
  );
}

function App() {
  const state = useSyncExternalStore(player.subscribe, player.snapshot);
  const [connectionTab, setConnectionTab] = useState<NonNullable<PlayerState["connectionKind"]>>("bluetooth");
  const [firmwareVersions, setFirmwareVersions] = useState<FirmwareVersions | null>();
  const bundledVersion = firmwareVersions?.version;
  const filePicker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
    void readBundledFirmwareVersions(signal).then(versions => {
      if (!request.signal.aborted) setFirmwareVersions(versions);
    }, () => {
      if (!request.signal.aborted) setFirmwareVersions(null);
    });
    return () => request.abort();
  }, []);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const online = state.connection === "online";
  const connecting = state.connection === "connecting";
  const connectDevice = (kind?: PlayerState["connectionKind"]): void => {
    if (bundledVersion) void player.connect(bundledVersion, kind);
  };
  const upgradeLabel = bundledVersion && (!state.firmwareVersion ||
    state.firmwareVersion.localeCompare(bundledVersion, "en", { numeric: true }) < 0)
    ? messages.firmwareUpgrade(bundledVersion) : undefined;
  const wired = state.connectionKind === "usb" || (online && state.sampleRate === 48000);
  const playing = state.phase === "playing";
  const loading = state.phase === "preloading";
  const playbackAction = playing ? messages.pause : messages.stream;
  const add = () => filePicker.current?.click();
  const trackName = (id: number | string) => state.tracks.find(track => track.id === id)?.file.name ?? String(id);

  if (!state.entered) {
    const connectionError = state.connectionKind === connectionTab ? state.error : "";
    return (
      <main className="connect-screen">
        <header className="connect-actions">
          <FirmwareButton disabled={connecting} versions={firmwareVersions} />
          <Button asChild variant="ghost" className="min-h-11">
            <a href="https://github.com/599316527/esp32s3-mic-bridge/releases">
              <IconBrandGithub aria-hidden="true" />
              CLI
            </a>
          </Button>
        </header>
        <div className="connect-content">
          <Brand intro={messages.brandIntro} />
          <Tabs
            className="connection-tabs"
            value={connectionTab}
            onValueChange={value => setConnectionTab(value === "usb" ? "usb" : "bluetooth")}
          >
            <TabsList aria-label={messages.connectionMethod}>
              <TabsTrigger value="bluetooth" disabled={connecting}>
                <IconBluetooth aria-hidden="true" />{messages.bluetoothTab}
              </TabsTrigger>
              <TabsTrigger value="usb" disabled={connecting}>
                <IconUsb aria-hidden="true" />{messages.usbTab}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="bluetooth" className="connection-panel">
              <img
                className="connection-illustration"
                src="/illustrations/bluetooth-routing.webp"
                width="2172"
                height="724"
                alt={messages.bluetoothFlowAlt}
              />
              <Button
                type="button"
                size="lg"
                className="connection-bluetooth-button min-h-11"
                disabled={connecting || !bundledVersion}
                onClick={() => connectDevice("bluetooth")}
              >
                <IconBluetooth aria-hidden="true" />
                {connecting && state.connectionKind === "bluetooth" ? messages.connecting : messages.connectBluetooth}
              </Button>
            </TabsContent>
            <TabsContent value="usb" className="connection-panel">
              <img
                className="connection-illustration"
                src="/illustrations/usb-routing.webp"
                width="2172"
                height="724"
                alt={messages.usbFlowAlt}
              />
              <Button
                type="button"
                size="lg"
                className="min-h-11"
                disabled={connecting || !bundledVersion}
                onClick={() => connectDevice("usb")}
              >
                <IconUsb aria-hidden="true" />
                {connecting && state.connectionKind === "usb" ? messages.connecting : messages.connectUsb}
              </Button>
            </TabsContent>
          </Tabs>
          {connectionError && <p className="feedback" role="alert">{connectionError}</p>}
        </div>
        <HelpAccordion />
      </main>
    );
  }

  return (
    <Toast.Provider label={messages.toastNotifications}>
      <input
        ref={filePicker} type="file" accept="audio/*" multiple hidden
        onChange={event => {
          const { files } = event.currentTarget;
          if (files) player.addFiles(Array.from(files));
          event.currentTarget.value = "";
        }}
      />
      <header className="banner">
        <div className="banner-inner">
          <div className="banner-group banner-start">
            <Brand />
            {state.tracks.length > 0 && (
              <div className="banner-add" role="group" aria-label={messages.playlistActions}>
                <Button
                  type="button" size="sm" variant="outline" className="banner-add-main rounded-r-none"
                  aria-label={messages.addAudio} title={messages.addAudio} disabled={state.controlling} onClick={add}
                >
                  <IconPlus aria-hidden="true" /><span>{messages.addAudio}</span>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button" size="icon-sm" variant="outline"
                      className="w-7 rounded-l-none border-l-0 data-[state=open]:bg-accent"
                      aria-label={messages.morePlaylistActions} title={messages.morePlaylistActions} disabled={state.controlling}
                    >
                      <IconChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    side="bottom" align="end" sideOffset={6} collisionPadding={12}
                    aria-describedby="playlist-storage-usage" className="border-border"
                  >
                    <DropdownMenuItem variant="destructive" onSelect={() => void player.removeTracks()}>
                      <IconTrash aria-hidden="true" />{messages.clearPlaylist}
                    </DropdownMenuItem>
                    <DropdownMenuItem id="playlist-storage-usage" disabled
                      className="tabular-nums text-muted-foreground data-[disabled]:opacity-100">
                      {messages.storageUsage(state.storedBytes === undefined ? "—" : formatStorage(state.storedBytes))}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
          <div className="transport" role="group" aria-label={messages.controls}>
            <Button
              type="button" variant="ghost" className="transport-play"
              aria-label={playbackAction} title={playbackAction}
              disabled={!online || loading || state.controlling || state.tracks.length === 0}
              onClick={() => void player.togglePlayback()}
            >
              {loading
                ? <IconLoader2 className="size-5 animate-spin" aria-hidden="true" />
                : playing
                  ? <IconPlayerPauseFilled className="size-5" aria-hidden="true" />
                  : <IconBroadcast className="size-5" aria-hidden="true" />}
              <span>{playbackAction}</span>
            </Button>
            <Button
              type="button" size="icon" variant="ghost" className="transport-stop" aria-label={messages.stop} title={messages.stop}
              disabled={state.controlling || state.phase === "idle" || state.phase === "done"}
              onClick={() => void player.stop()}
            >
              <IconPlayerStopFilled aria-hidden="true" />
            </Button>
          </div>
          <div className="banner-group banner-end">
            {online ? (
              <div className="device device-online" title={state.deviceName}>
                {wired ? <IconUsb size={16} aria-hidden="true" /> : <IconBluetooth size={16} aria-hidden="true" />}
                <div className="device-identity">
                  <span>{state.deviceName}</span>
                  <div className="device-status">
                    <span>{messages.deviceAudioFormat(state.sampleRate)}</span>
                    <span className="shrink-0">· {state.firmwareVersion ? `v${state.firmwareVersion}` : messages.firmwareVersionUnknown}</span>
                    {upgradeLabel && (
                      <span className="device-upgrade" role="img" aria-label={upgradeLabel} title={upgradeLabel}>
                        <IconCircleArrowUp size={14} aria-hidden="true" />
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <Button
                type="button" variant="outline" className="device" disabled={connecting}
                title={state.deviceName} aria-label={connecting ? messages.reconnecting : messages.reconnect(state.deviceName)}
                onClick={() => connectDevice()}
              >
                {wired ? <IconPlugOff aria-hidden="true" /> : <IconBluetoothOff aria-hidden="true" />}
                <span>{connecting ? messages.reconnecting : messages.disconnected}</span>
              </Button>
            )}
            <SettingsButton state={state} />
          </div>
        </div>
        <Toast.Viewport label={`${messages.toastNotifications} ({hotkey})`} className="toast-viewport" />
      </header>
      <main className={state.tracks.length ? "playlist-page" : "playlist-page is-empty"} aria-label={messages.playlist}>
        {state.error && <p className="feedback" role="alert">{state.error}</p>}
        {state.storageError && <p className="feedback" role="alert">{state.storageError}</p>}
        {loading && <span className="sr-only" role="status">{messages.preloading}</span>}
        {state.tracks.length === 0 ? (
          <>
            <img className="state-illustration" src="/illustrations/empty-playlist.webp" width="264" height="176" alt="" />
            <Button type="button" disabled={state.controlling} onClick={add}><IconPlus aria-hidden="true" />{messages.addAudio}</Button>
          </>
        ) : (
          <DndContext
            sensors={sensors} collisionDetection={detectTrack}
            accessibility={{
              screenReaderInstructions: { draggable: messages.drag.instructions },
              announcements: {
                onDragStart: ({ active }) => messages.drag.start(trackName(active.id)),
                onDragOver: ({ active, over }) => over && over.id !== active.id
                  ? messages.drag.over(trackName(active.id), trackName(over.id)) : undefined,
                onDragEnd: ({ active, over }) => over
                  ? messages.drag.end(trackName(active.id)) : messages.drag.cancel(trackName(active.id)),
                onDragCancel: ({ active }) => messages.drag.cancel(trackName(active.id)),
              },
            }}
            onDragEnd={({ active, over }) => { if (over) player.reorder(String(active.id), String(over.id)); }}
          >
            <SortableContext items={state.tracks.map(track => track.id)} strategy={verticalListSortingStrategy}>
              <ol className="playlist">
                {state.tracks.map(track => <TrackRow key={track.id} track={track} state={state} />)}
              </ol>
            </SortableContext>
          </DndContext>
        )}
      </main>
      {playing && state.status?.state === "buffering" && state.status.underruns > 0 && (
        <Toast.Root defaultOpen type="background"
          className="toast-warning pointer-events-auto flex items-start gap-2 rounded-lg border px-4 py-3 text-sm shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <IconAlertTriangle size={20} className="shrink-0" aria-hidden="true" />
          <Toast.Description>{messages.errors.underrun}</Toast.Description>
        </Toast.Root>
      )}
    </Toast.Provider>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
document.documentElement.lang = language;
createRoot(root).render(<App />);
