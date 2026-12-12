import { useEffect, useState } from "react";
import { IconRepeat, IconRepeatOff, IconRepeatOnce } from "@tabler/icons-react";
import { RadioGroup, Toggle } from "radix-ui";
import { Button } from "./components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { messages } from "./i18n";
import { streamOpusFirmwareVersion, supportsOfflineOpus, supportsStreamOpus } from "./offline-opus";
import { player } from "./player";
import { playbackModes } from "./preferences";

const modeIcons = { none: IconRepeatOff, all: IconRepeat, single: IconRepeatOnce };

export function StreamOptions({ state }: { state: ReturnType<typeof player.snapshot> }) {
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
  return (
    <div className="stream-options-row">
      <TooltipProvider>
        <div className="stream-options" role="group" aria-label={messages.playbackSettings}>
          <RadioGroup.Root className="transport playback-modes" aria-label={messages.playbackMode} orientation="horizontal"
            value={state.playbackMode} disabled={state.controlling} onValueChange={value => {
              const mode = playbackModes.find(mode => mode === value);
              if (mode) player.setPlaybackMode(mode);
            }}>
            {playbackModes.map(mode => {
              const Icon = modeIcons[mode];
              return (
                <Tooltip key={mode}>
                  <TooltipTrigger asChild>
                    <span className="inline-flex">
                      <RadioGroup.Item value={mode} asChild>
                        <Button type="button" size="icon" variant="ghost" aria-label={messages.playbackModes[mode]}>
                          <Icon aria-hidden="true" />
                        </Button>
                      </RadioGroup.Item>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>{messages.playbackModes[mode]}</TooltipContent>
                </Tooltip>
              );
            })}
          </RadioGroup.Root>
          <div className="transport stream-compression">
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex" tabIndex={compressionHint && compressionDisabled ? 0 : undefined}>
                  <Toggle.Root pressed={state.compress} disabled={compressionDisabled}
                    onPressedChange={compress => void player.setCompression(compress)} asChild>
                    <Button type="button" size="icon" variant="ghost" aria-label={messages.deviceDownload.compression}>
                      <svg className="codec-icon" viewBox="0 0 32 24" aria-hidden="true">
                        <rect x="1" y="3" width="30" height="18" rx="4" fill="none" stroke="currentColor" strokeWidth="1.5" />
                        <text x="16" y="15.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="currentColor">
                          {state.compress ? "OPUS" : "PCM"}
                        </text>
                      </svg>
                    </Button>
                  </Toggle.Root>
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {messages.deviceDownload.compression}
                <p>{state.compress ? "OPUS" : "PCM"}</p>
                {compressionHint && <p>{compressionHint}</p>}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </TooltipProvider>
    </div>
  );
}
