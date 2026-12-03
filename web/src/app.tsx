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
  IconBluetooth, IconBluetoothOff, IconBrandGithub, IconBroadcast, IconChevronDown, IconCircleArrowUp,
  IconGhost2, IconGripVertical, IconLoader2, IconPlayerPauseFilled, IconPlayerStopFilled, IconPlugOff,
  IconPlus, IconSettings, IconTrash, IconUsb,
} from "@tabler/icons-react";
import { Dialog } from "radix-ui";
import { Button } from "./components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu";
import { Input } from "./components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover";
import { Switch } from "./components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./components/ui/tabs";
import { FirmwareButton } from "./firmware-dialog";
import { readBundledFirmwareVersion } from "./firmware-version";
import { language, messages } from "./i18n";
import { player } from "./player";
import type { Track } from "./player";
import { Waveform } from "./waveform";

type PlayerState = ReturnType<typeof player.snapshot>;
const detectTrack: CollisionDetection = args => args.pointerCoordinates ? pointerWithin(args) : closestCenter(args);

function Brand() {
  return (
    <div className="brand">
      <img src="/logo.svg" width="36" height="36" alt="" />
      <h1>MicBridge</h1>
    </div>
  );
}

function SettingsButton({ state }: { state: PlayerState }) {
  const [value, setValue] = useState(String(state.preload));
  const input = useRef<HTMLInputElement>(null);
  const locked = state.phase === "playing" || state.phase === "paused" ||
    state.phase === "preloading" || state.controlling;
  const commit = () => {
    const field = input.current;
    if (field?.validity.valid) player.setPreload(field.valueAsNumber);
    setValue(String(player.snapshot().preload));
  };
  return (
    <Popover onOpenChange={open => { if (open) setValue(String(state.preload)); else commit(); }}>
      <PopoverTrigger asChild>
        <Button type="button" size="icon" variant="ghost" aria-label={messages.settings} title={messages.settings}>
          <IconSettings aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={messages.playbackSettings} className="w-60 border-border">
        <form onSubmit={event => { event.preventDefault(); commit(); }}>
          <label className="mb-2 block text-sm font-medium" htmlFor="preload">{messages.preloadDuration}</label>
          <div className="flex items-center gap-2">
            <Input
              ref={input} id="preload" type="number" min={3} max={30} step={1} required
              disabled={locked} value={value}
              onChange={event => setValue(event.currentTarget.value)}
              onBlur={commit}
            />
            <span className="text-sm text-muted-foreground">{messages.seconds}</span>
          </div>
        </form>
        <div className="mt-4 flex items-center justify-between border-t border-border pt-3">
          <label className="text-sm font-medium" htmlFor="loop-playback">{messages.loop}</label>
          <Switch id="loop-playback" checked={state.loop} onCheckedChange={player.setLoop} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

function formatDuration(duration: number): string {
  const seconds = Math.floor(duration);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function TrackRow({ track, state }: { track: Track; state: PlayerState }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: track.id });
  const current = state.currentId === track.id;
  const peaks = current ? state.peaks : undefined;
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
        {peaks && (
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
      {peaks && <Waveform peaks={peaks} status={state.status} />}
    </li>
  );
}

function App() {
  const state = useSyncExternalStore(player.subscribe, player.snapshot);
  const [connectionTab, setConnectionTab] = useState<NonNullable<PlayerState["connectionKind"]>>("bluetooth");
  const [bundledVersion, setBundledVersion] = useState<string | null>();
  const filePicker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
    void readBundledFirmwareVersion(signal).then(version => {
      if (!request.signal.aborted) setBundledVersion(version);
    }, () => {
      if (!request.signal.aborted) setBundledVersion(null);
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
        <Button asChild variant="ghost" className="min-h-11 justify-self-end">
          <a href="https://github.com/599316527/esp32s3-mic-bridge/releases">
            <IconBrandGithub aria-hidden="true" />
            CLI
          </a>
        </Button>
        <div className="connect-content">
          <Brand />
          <p className="connection-intro">
            {messages.connectionIntro}{"\u00a0"}
            <Dialog.Root>
              <Dialog.Trigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="connection-info-trigger"
                  aria-label={messages.whyMicBridge}
                  title={messages.whyMicBridge}
                >
                  <IconGhost2 className="size-4" aria-hidden="true" />
                </Button>
              </Dialog.Trigger>
              <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
                <Dialog.Content className="connection-info-dialog fixed top-1/2 left-1/2 z-50 w-[calc(100%-2*var(--gutter))] max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-popover p-6 text-popover-foreground">
                  <Dialog.Title className="text-xl font-semibold">{messages.whyMicBridge}</Dialog.Title>
                  <Dialog.Description className="mt-2 text-sm text-muted-foreground">
                    {messages.speakerRecordingExplanation}
                  </Dialog.Description>
                  <img
                    className="connection-illustration mt-4"
                    src="/illustrations/speaker-phone-loss.webp"
                    width="2172"
                    height="724"
                    alt={messages.speakerRecordingAlt}
                  />
                  <div className="mt-4 flex justify-end">
                    <Dialog.Close asChild>
                      <Button type="button" variant="ghost" className="min-h-11">{messages.close}</Button>
                    </Dialog.Close>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          </p>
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
                className="state-illustration connection-illustration"
                src="/illustrations/bluetooth-routing.webp"
                width="2172"
                height="724"
                alt={messages.bluetoothFlowAlt}
              />
              <p className="connection-mode-description">{messages.bluetoothModeDescription}</p>
              <Button
                type="button"
                size="lg"
                className="connection-bluetooth-button"
                disabled={connecting || !bundledVersion}
                onClick={() => connectDevice("bluetooth")}
              >
                <IconBluetooth aria-hidden="true" />
                {connecting && state.connectionKind === "bluetooth" ? messages.connecting : messages.connectBluetooth}
              </Button>
            </TabsContent>
            <TabsContent value="usb" className="connection-panel">
              <img
                className="state-illustration connection-illustration"
                src="/illustrations/usb-routing.webp"
                width="2172"
                height="724"
                alt={messages.usbFlowAlt}
              />
              <p className="connection-mode-description">{messages.usbModeDescription}</p>
              <Button
                type="button"
                size="lg"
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
        <footer className="flex flex-wrap items-center justify-center gap-x-2 text-center">
          <FirmwareButton disabled={connecting} version={bundledVersion} />
        </footer>
      </main>
    );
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
              <div className="banner-add" role="group" aria-label={messages.playlistActions}>
                <Button
                  type="button" variant="outline" className="banner-add-main rounded-r-none"
                  aria-label={messages.addAudio} title={messages.addAudio} disabled={state.controlling} onClick={add}
                >
                  <IconPlus aria-hidden="true" /><span>{messages.addAudio}</span>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button" size="icon" variant="outline" className="rounded-l-none border-l-0"
                      aria-label={messages.morePlaylistActions} title={messages.morePlaylistActions} disabled={state.controlling}
                    >
                      <IconChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="border-border">
                    <DropdownMenuItem variant="destructive" onSelect={() => void player.removeTracks()}>
                      <IconTrash aria-hidden="true" />{messages.clearPlaylist}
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
              disabled={!online || state.controlling || state.phase === "idle" || state.phase === "done"}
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
                    <span>{messages.connected}</span>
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
      </header>
      <main className={state.tracks.length ? "playlist-page" : "playlist-page is-empty"} aria-label={messages.playlist}>
        {state.error && <p className="feedback" role="alert">{state.error}</p>}
        {loading && <span className="sr-only" role="status">{messages.preloading}</span>}
        {playing && state.status?.state === "buffering" && state.status.underruns > 0 && (
          <p className="feedback feedback-notice" role="status">{state.status.error}</p>
        )}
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
            onDragEnd={({ active, over }) => { if (over) player.reorder(Number(active.id), Number(over.id)); }}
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
createRoot(root).render(<App />);
