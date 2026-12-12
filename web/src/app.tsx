import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  IconBluetooth, IconBrandGithub, IconBroadcast, IconChevronDown,
  IconDeviceLaptop, IconDevices, IconDownload, IconLoader2, IconPlayerPauseFilled, IconPlayerStopFilled,
  IconPlus, IconUsb,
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
import { formatDuration } from "./format";
import { HelpAccordion } from "./help-accordion";
import { language, messages } from "./i18n";
import { OfflinePage } from "./offline-page";
import { player } from "./player";
import { SettingsButton } from "./settings-button";
import { StreamOptions } from "./stream-options";
import { StreamPlaylist } from "./stream-playlist";
import { Waveform } from "./waveform";

const zeroWaveform = new Uint8Array(512);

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
  const online = state.devices.some(device => device.state === "online");
  const connecting = state.choosing !== undefined;
  const connectDevice = (kind: ConnectionKind): void => {
    if (bundledVersion) void player.connect(kind, bundledVersion, connectionTab === "offline" ? "offline" : "stream");
  };
  const playing = state.phase === "playing";
  const currentTrack = state.tracks.find(track => track.id === state.currentId);
  const underrun = playing && !!state.progress?.underrun;
  useEffect(() => {
    if (underrun) feedback.toast("warning", messages.errors.underrun);
  }, [underrun]);
  const loading = online && state.phase === "preloading";
  const playbackAction = playing ? messages.pause : messages.stream;
  const add = () => filePicker.current?.click();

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
          </div>
          <div className="banner-transport">
            <StreamOptions state={state} />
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
          <>
            <section className="current-track" aria-label={messages.currentAudio}>
              <div className="current-track-header" data-empty={!currentTrack || undefined}>
                <FileName className="track-name" name={currentTrack?.file.name ?? "\u00a0"} />
                <span className="track-duration">
                  <span className="sr-only">{messages.playedTime} </span>{formatDuration(state.progress?.played ?? 0)}
                  {" / "}<span className="sr-only">{messages.loadedTime} </span>{formatDuration(state.progress?.received ?? 0)}
                  {" / "}<span className="sr-only">{messages.totalTime} </span>{currentTrack?.duration === undefined ? "—" : formatDuration(currentTrack.duration)}
                </span>
              </div>
              <Waveform levels={state.waveform ?? zeroWaveform} progress={state.progress}
                onSeek={currentTrack && online && !state.controlling ? player.seek : undefined} />
            </section>
            <StreamPlaylist state={state} onAdd={add} />
          </>
        )}
      </main>
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
document.documentElement.lang = language;
createRoot(root).render(<><App /><FeedbackHost /></>);
