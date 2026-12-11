import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  closestCenter, DndContext, KeyboardSensor, pointerWithin, PointerSensor, useSensor, useSensors,
} from "@dnd-kit/core";
import type { CollisionDetection } from "@dnd-kit/core";
import {
  SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  IconBluetooth, IconBrandGithub, IconBroadcast, IconChevronDown,
  IconDeviceLaptop, IconDevices, IconDownload, IconGripVertical, IconLoader2, IconPlayerPauseFilled, IconPlayerStopFilled,
  IconPlus, IconTrash, IconUsb,
} from "@tabler/icons-react";
import type { ConnectionKind } from "./api";
import { ConnectionDemo } from "./connection-demo";
import { demoDownload } from "./demo-download";
import { DeviceControls } from "./device-controls";
import { Button } from "./components/ui/button";
import { ButtonGroup } from "./components/ui/button-group";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";
import { FileName } from "./file-name";
import { feedback } from "./feedback";
import { FeedbackHost } from "./feedback-host";
import { FirmwareButton } from "./firmware-dialog";
import { readBundledFirmwareVersions, type FirmwareVersions } from "./firmware-version";
import { formatDuration, formatStorage } from "./format";
import { HelpAccordion } from "./help-accordion";
import { language, messages } from "./i18n";
import { OfflinePage } from "./offline-page";
import { player } from "./player";
import type { Track } from "./player";
import { SettingsButton } from "./settings-button";
import { Waveform } from "./waveform";

type PlayerState = ReturnType<typeof player.snapshot>;
const detectTrack: CollisionDetection = args => args.pointerCoordinates ? pointerWithin(args) : closestCenter(args);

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
      <FileName className="track-name" name={track.file.name} />
      <span className="track-duration">
        {waveform && (
          <>
            <span className="sr-only">{messages.playedTime} </span>
            {formatDuration(state.progress?.played ?? 0)}
            {" / "}
            <span className="sr-only">{messages.loadedTime} </span>
            {formatDuration(state.progress?.received ?? 0)}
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
      {waveform && <Waveform levels={waveform} progress={state.progress} />}
    </li>
  );
}

function App() {
  const state = useSyncExternalStore(player.subscribe, player.snapshot);
  const [connectionTab, setConnectionTab] = useState<ConnectionKind | "offline">("bluetooth");
  const [firmwareVersions, setFirmwareVersions] = useState<FirmwareVersions | null>();
  const bundledVersion = firmwareVersions?.version;
  const filePicker = useRef<HTMLInputElement>(null);
  const bluetoothIllustration = useRef<HTMLImageElement>(null);
  useEffect(() => {
    let unmounted = false;
    const start = () => {
      if (!unmounted) demoDownload.start();
    };
    const preloadAfterIllustration = () => {
      const image = bluetoothIllustration.current;
      if (image) void image.decode().then(start, start);
      else start();
    };
    if (document.readyState === "complete") preloadAfterIllustration();
    else window.addEventListener("load", preloadAfterIllustration, { once: true });
    return () => {
      unmounted = true;
      window.removeEventListener("load", preloadAfterIllustration);
    };
  }, []);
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
  const online = state.devices.some(device => device.state === "online");
  const connecting = state.choosing !== undefined;
  const connectDevice = (kind: ConnectionKind): void => {
    if (bundledVersion) void player.connect(kind, bundledVersion, connectionTab === "offline" ? "offline" : "stream");
  };
  const playing = state.phase === "playing";
  const underrun = playing && !!state.progress?.underrun;
  useEffect(() => {
    if (underrun) feedback.toast("warning", messages.errors.underrun);
  }, [underrun]);
  const loading = online && state.phase === "preloading";
  const playbackAction = playing ? messages.pause : messages.stream;
  const add = () => filePicker.current?.click();
  const trackName = (id: number | string) => state.tracks.find(track => track.id === id)?.file.name ?? String(id);

  const offlineDevice = state.mode === "offline" ? state.devices[0] : undefined;
  if (!state.entered || state.mode === "offline" && !offlineDevice) {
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
            onValueChange={value => setConnectionTab(value === "offline" ? "offline" : value === "usb" ? "usb" : "bluetooth")}
          >
            <TabsList className="grid-cols-3" aria-label={messages.connectionScenario}>
              <TabsTrigger value="bluetooth" className="px-1 sm:px-3" disabled={connecting}>
                <IconDevices aria-hidden="true" />{messages.bluetoothTab}
              </TabsTrigger>
              <TabsTrigger value="usb" className="px-1 sm:px-3" disabled={connecting}>
                <IconDeviceLaptop aria-hidden="true" />{messages.usbTab}
              </TabsTrigger>
              <TabsTrigger value="offline" className="px-1 sm:px-3" disabled={connecting}>
                <IconDownload aria-hidden="true" />{messages.offlineTab}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="bluetooth" className="connection-panel">
              <img
                ref={bluetoothIllustration}
                className="connection-illustration"
                src="/illustrations/bluetooth-routing.webp"
                width="2172"
                height="724"
                alt={messages.bluetoothFlowAlt}
              />
              <div className="flex flex-wrap items-center justify-center gap-3">
                <Button
                  type="button"
                  size="lg"
                  className="connection-bluetooth-button min-h-11"
                  disabled={connecting || !bundledVersion}
                  onClick={() => connectDevice("bluetooth")}
                >
                  <IconBluetooth aria-hidden="true" />
                  {state.choosing === "bluetooth" ? messages.connecting : messages.connectBluetooth}
                </Button>
                <ConnectionDemo />
              </div>
            </TabsContent>
            <TabsContent value="offline" className="connection-panel">
              <figure className="connection-illustration offline-routing">
                <img src="/illustrations/offline-routing.webp" width="2172" height="724" alt={messages.offlineFlowAlt} />
                <span className="offline-step offline-step-download" aria-hidden="true">{messages.offlineDownloadStep}</span>
                <span className="offline-step offline-step-play" aria-hidden="true">{messages.offlinePlayStep}</span>
              </figure>
              <ButtonGroup>
                <Button type="button" size="lg" className="min-h-11" disabled={connecting || !bundledVersion}
                  onClick={() => connectDevice("usb")}>
                  <IconUsb aria-hidden="true" />
                  {connecting ? messages.connecting : messages.connectUsb}
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" size="icon-lg" className="h-11 w-9 split-trigger"
                      aria-label={messages.offlineConnectionOptions} disabled={connecting || !bundledVersion}>
                      <IconChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuGroup>
                      <DropdownMenuItem onSelect={() => connectDevice("bluetooth")}>
                        <IconBluetooth aria-hidden="true" />{messages.connectBluetooth}
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </ButtonGroup>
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
                {state.choosing === "usb" ? messages.connecting : messages.connectUsb}
              </Button>
            </TabsContent>
          </Tabs>
        </div>
        <HelpAccordion />
      </main>
    );
  }

  if (offlineDevice) {
    return <OfflinePage key={offlineDevice.id} device={offlineDevice} tracks={state.tracks} controlling={state.controlling}
      brand={<Brand />} controls={<DeviceControls state={state} versions={firmwareVersions ?? undefined} />} />;
  }

  return (
    <>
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
              <ButtonGroup className="banner-add" aria-label={messages.playlistActions}>
                <Button
                  type="button" size="sm" variant="outline" className="banner-add-main"
                  aria-label={messages.addAudio} title={messages.addAudio} disabled={state.controlling} onClick={add}
                >
                  <IconPlus aria-hidden="true" /><span>{messages.addAudio}</span>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button" size="icon-sm" variant="outline"
                      className="w-7 data-[state=open]:bg-accent"
                      aria-label={messages.morePlaylistActions} title={messages.morePlaylistActions} disabled={state.controlling}
                    >
                      <IconChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    side="bottom" align="end" sideOffset={6} collisionPadding={12}
                    aria-describedby="playlist-storage-usage" className="border-border"
                  >
                    <DropdownMenuGroup>
                      <DropdownMenuItem variant="destructive" onSelect={() => void player.removeTracks()}>
                        <IconTrash aria-hidden="true" />{messages.clearPlaylist}
                      </DropdownMenuItem>
                      <DropdownMenuItem id="playlist-storage-usage" disabled
                        className="tabular-nums text-muted-foreground data-[disabled]:opacity-100">
                        {messages.storageUsage(state.storedBytes === undefined ? "—" : formatStorage(state.storedBytes))}
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </ButtonGroup>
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
            <DeviceControls state={state} versions={firmwareVersions ?? undefined} />
            <SettingsButton state={state} />
          </div>
        </div>
      </header>
      <main className={state.tracks.length ? "playlist-page" : "playlist-page is-empty"} aria-label={messages.playlist}>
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
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
document.documentElement.lang = language;
createRoot(root).render(<><App /><FeedbackHost /></>);
