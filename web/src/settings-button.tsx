import { useRef, useState } from "react";
import { IconSettings } from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover";
import { Switch } from "./components/ui/switch";
import { messages } from "./i18n";
import { notificationPermission } from "./notifications";
import { player } from "./player";

export function SettingsButton({ state }: { state: ReturnType<typeof player.snapshot> }) {
  const [value, setValue] = useState(String(state.preload));
  const [permission, setPermission] = useState(notificationPermission);
  const [requesting, setRequesting] = useState(false);
  const [failed, setFailed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const locked = state.phase === "playing" || state.phase === "paused" ||
    state.phase === "preloading" || state.controlling;
  const commit = () => {
    const field = input.current;
    if (field?.validity.valid) player.setPreload(field.valueAsNumber);
    field?.setCustomValidity("");
    setValue(String(player.snapshot().preload));
  };
  const requestPermission = async (): Promise<void> => {
    if (requesting || notificationPermission() !== "default") return;
    setFailed(false);
    setRequesting(true);
    try {
      setPermission(await Notification.requestPermission());
    } catch (error) {
      console.warn(messages.notificationFailed, error);
      setFailed(true);
    } finally {
      setRequesting(false);
    }
  };
  return (
    <Popover onOpenChange={open => {
      if (open) {
        setValue(String(state.preload));
        setPermission(notificationPermission());
        setFailed(false);
      } else commit();
    }}>
      <PopoverTrigger asChild>
        <Button type="button" size="icon" variant="ghost" aria-label={messages.settings} title={messages.settings}>
          <IconSettings aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={messages.playbackSettings}
        className="max-h-[var(--radix-popover-content-available-height)] w-64 overflow-y-auto border-border">
        <form onSubmit={event => { event.preventDefault(); commit(); }}>
          <label className="mb-2 block text-sm font-medium" htmlFor="preload">{messages.preloadDuration}</label>
          <div className="flex items-center gap-2">
            <Input
              ref={input} id="preload" type="number" min={3} max={30} step={1} required
              disabled={locked} value={value}
              onChange={event => {
                event.currentTarget.setCustomValidity("");
                setValue(event.currentTarget.value);
              }}
              onInvalid={event => event.currentTarget.setCustomValidity(messages.preloadInvalid)}
              onBlur={commit}
            />
            <span className="text-sm text-muted-foreground">{messages.seconds}</span>
          </div>
        </form>
        <div className="mt-4 grid gap-3 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-3">
            <label className="text-sm font-medium" htmlFor="loop-playback">{messages.loop}</label>
            <Switch id="loop-playback" checked={state.loop} onCheckedChange={player.setLoop} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <label className="text-sm font-medium" htmlFor="auto-reconnect">{messages.autoReconnect}</label>
            <Switch id="auto-reconnect" checked={state.autoReconnect} onCheckedChange={player.setAutoReconnect} />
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
        {failed && <p className="mt-2 text-xs text-destructive" role="alert">{messages.notificationFailed}</p>}
      </PopoverContent>
    </Popover>
  );
}
