import { useRef, useState, useSyncExternalStore } from "react";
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
  IconBluetooth, IconBluetoothOff, IconChevronDown, IconGripVertical, IconPlayerPauseFilled,
  IconPlayerPlayFilled, IconPlayerStopFilled, IconPlus, IconSettings, IconTrash,
} from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu";
import { Input } from "./components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover";
import { Switch } from "./components/ui/switch";
import { BYTES_PER_SECOND } from "./pcm";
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
        <Button type="button" size="icon" variant="ghost" aria-label="设置" title="设置">
          <IconSettings aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="播放设置" className="w-60 border-border">
        <form onSubmit={event => { event.preventDefault(); commit(); }}>
          <label className="mb-2 block text-sm font-medium" htmlFor="preload">预加载时长</label>
          <div className="flex items-center gap-2">
            <Input
              ref={input} id="preload" type="number" min={3} max={30} step={1} required
              disabled={locked} value={value}
              onChange={event => setValue(event.currentTarget.value)}
              onBlur={commit}
            />
            <span className="text-sm text-muted-foreground">秒</span>
          </div>
        </form>
        <div className="mt-4 flex items-center justify-between border-t border-border pt-3">
          <label className="text-sm font-medium" htmlFor="loop-playback">循环播放</label>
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
        aria-label={`调整 ${track.file.name} 的顺序`}
      >
        <IconGripVertical aria-hidden="true" />
      </Button>
      <span className="track-name" title={track.file.name}>{track.file.name}</span>
      <span className="track-duration">
        {peaks && (
          <>
            <span className="sr-only">播放时长 </span>
            {formatDuration((state.status?.played ?? 0) / BYTES_PER_SECOND)}
            {" / "}
            <span className="sr-only">已加载时长 </span>
            {formatDuration((state.status?.received ?? 0) / BYTES_PER_SECOND)}
            {" / "}
            <span className="sr-only">总时长 </span>
          </>
        )}
        {duration}
      </span>
      <Button
        type="button" size="icon-sm" variant="ghost" className="track-delete"
        aria-label={`删除 ${track.file.name}`} title="删除音频" disabled={state.controlling}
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
  const filePicker = useRef<HTMLInputElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const online = state.connection === "online";
  const connecting = state.connection === "connecting";
  const playing = state.phase === "playing";
  const loading = state.phase === "preloading";
  const add = () => filePicker.current?.click();

  if (!state.entered) {
    return (
      <main className="connect-screen">
        <Brand />
        <img className="state-illustration" src="/illustrations/bluetooth-pairing.webp" width="264" height="176" alt="" />
        <Button type="button" size="lg" disabled={connecting} onClick={() => void player.connect()}>
          <IconBluetooth aria-hidden="true" />{connecting ? "正在连接" : "连接蓝牙设备"}
        </Button>
        {state.error && <p className="feedback" role="alert">{state.error}</p>}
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
              <div className="banner-add" role="group" aria-label="播放列表操作">
                <Button
                  type="button" variant="outline" className="banner-add-main rounded-r-none"
                  aria-label="添加音频" title="添加音频" disabled={state.controlling} onClick={add}
                >
                  <IconPlus aria-hidden="true" /><span>添加音频</span>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button" size="icon" variant="outline" className="rounded-l-none border-l-0"
                      aria-label="更多播放列表操作" title="更多播放列表操作" disabled={state.controlling}
                    >
                      <IconChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="border-border">
                    <DropdownMenuItem variant="destructive" onSelect={() => void player.removeTracks()}>
                      <IconTrash aria-hidden="true" />清空列表
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
          </div>
          <div className="transport" role="group" aria-label="播放控制">
            <Button
              type="button" size="icon" variant="ghost" className="transport-play"
              aria-label={playing ? "暂停" : "播放"} title={playing ? "暂停" : "播放"}
              disabled={!online || loading || state.controlling || state.tracks.length === 0}
              onClick={() => void player.togglePlayback()}
            >
              {playing
                ? <IconPlayerPauseFilled className="size-5" aria-hidden="true" />
                : <IconPlayerPlayFilled className="size-5" aria-hidden="true" />}
            </Button>
            <Button
              type="button" size="icon" variant="ghost" className="transport-stop" aria-label="停止" title="停止"
              disabled={!online || state.controlling || state.phase === "idle" || state.phase === "done"}
              onClick={() => void player.stop()}
            >
              <IconPlayerStopFilled aria-hidden="true" />
            </Button>
          </div>
          <div className="banner-group banner-end">
            {online ? (
              <div className="device device-online" title={state.deviceName}>
                <IconBluetooth size={16} aria-hidden="true" />
                <div className="device-identity">
                  <span>{state.deviceName}</span>
                  <span className="device-status">已连接</span>
                </div>
              </div>
            ) : (
              <Button
                type="button" variant="outline" className="device" disabled={connecting}
                title={state.deviceName} aria-label={connecting ? "正在重连" : `重连 ${state.deviceName}`}
                onClick={() => void player.connect()}
              >
                <IconBluetoothOff aria-hidden="true" /><span>{connecting ? "正在重连" : "已断开 · 重连"}</span>
              </Button>
            )}
            <SettingsButton state={state} />
          </div>
        </div>
      </header>
      <main className={state.tracks.length ? "playlist-page" : "playlist-page is-empty"} aria-label="播放列表">
        {state.error && <p className="feedback" role="alert">{state.error}</p>}
        {loading && <span className="sr-only" role="status">正在预加载</span>}
        {playing && state.status?.state === "buffering" && state.status.underruns > 0 && (
          <p className="feedback feedback-notice" role="status">{state.status.error}</p>
        )}
        {state.tracks.length === 0 ? (
          <>
            <img className="state-illustration" src="/illustrations/empty-playlist.webp" width="264" height="176" alt="" />
            <Button type="button" disabled={state.controlling} onClick={add}><IconPlus aria-hidden="true" />添加音频</Button>
          </>
        ) : (
          <DndContext
            sensors={sensors} collisionDetection={detectTrack}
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
createRoot(root).render(<App />);
