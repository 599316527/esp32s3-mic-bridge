import { useEffect, useState } from "react";
import { IconSettings } from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover";
import { Switch } from "./components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { feedback } from "./feedback";
import { messages } from "./i18n";
import { notificationPermission } from "./notifications";
import { streamOpusFirmwareVersion, supportsOfflineOpus, supportsStreamOpus } from "./offline-opus";
import { player } from "./player";

export function SettingsButton({ state }: { state: ReturnType<typeof player.snapshot> }) {
  const [permission, setPermission] = useState(notificationPermission);
  const [requesting, setRequesting] = useState(false);
  const [opus, setOpus] = useState<{ 1: boolean; 2: boolean }>();
  useEffect(() => {
    let current = true;
    void Promise.all([supportsOfflineOpus(1), supportsOfflineOpus(2)]).then(([mono, stereo]) => {
      if (current) setOpus({ 1: mono, 2: stereo });
    });
    return () => { current = false; };
  }, []);
  const connected = state.devices.filter(device => device.state === "online");
  const compressionHint = connected.some(device => !supportsStreamOpus(device.firmwareVersion))
    ? messages.deviceDownload.compressionFirmware(streamOpusFirmwareVersion)
    : opus && connected.some(device => !opus[device.channels ?? 1])
      ? messages.deviceDownload.compressionBrowser : undefined;
  const compressionDisabled = !player.canChangeCompression() || !state.compress && (!opus || !!compressionHint);
  const requestPermission = async (): Promise<void> => {
    if (requesting || notificationPermission() !== "default") return;
    setRequesting(true);
    try {
      setPermission(await Notification.requestPermission());
    } catch (error) {
      console.warn(messages.notificationFailed, error);
      feedback.toast("error", messages.notificationFailed);
    } finally {
      setRequesting(false);
    }
  };
  return (
    <Popover onOpenChange={open => {
      if (open) {
        setPermission(notificationPermission());
      }
    }}>
      <PopoverTrigger asChild>
        <Button type="button" size="icon" variant="ghost" aria-label={messages.settings} title={messages.settings}>
          <IconSettings aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={messages.playbackSettings}
        className="max-h-[var(--radix-popover-content-available-height)] w-64 overflow-y-auto border-border">
        <div className="grid gap-3">
          <div className="flex items-center justify-between gap-3">
            <label className="text-sm font-medium" htmlFor="loop-playback">{messages.loop}</label>
            <Switch id="loop-playback" checked={state.loop} onCheckedChange={player.setLoop} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <label className="text-sm font-medium" htmlFor="auto-reconnect">{messages.autoReconnect}</label>
            <Switch id="auto-reconnect" checked={state.autoReconnect} onCheckedChange={player.setAutoReconnect} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <label className="text-sm font-medium" htmlFor="stream-compression">{messages.deviceDownload.compression}</label>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex" tabIndex={compressionHint && compressionDisabled ? 0 : undefined}>
                    <Switch id="stream-compression" checked={state.compress} disabled={compressionDisabled}
                      onCheckedChange={compress => void player.setCompression(compress)} />
                  </span>
                </TooltipTrigger>
                {compressionHint && <TooltipContent>{compressionHint}</TooltipContent>}
              </Tooltip>
            </TooltipProvider>
          </div>
        </div>
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-border pt-3">
          <div>
            <p className="text-sm font-medium">{messages.notificationPermission}</p>
            <p className="text-xs text-muted-foreground" role="status">{messages.notificationPermissionStatus[permission]}</p>
          </div>
          {permission === "default" && (
            <Button type="button" variant="outline" size="sm" disabled={requesting}
              onClick={() => void requestPermission()}>{messages.allowNotifications}</Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
