import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import type { TrackProgress } from "./track-stream";
import { formatDuration } from "./format";
import { messages } from "./i18n";

type WaveformProps = {
  levels: Uint8Array; progress: TrackProgress | undefined; onSeek?: ((seconds: number) => void) | undefined;
};

export function Waveform({ levels, progress, onSeek }: WaveformProps) {
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(1);
  const [hover, setHover] = useState<number>();
  useLayoutEffect(() => {
    const element = svg.current;
    if (!element) return;
    const measure = () => setWidth(Math.max(1, element.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { path, zeroPath } = useMemo(() => {
    const count = Math.min(levels.length, Math.max(1, Math.floor(width / 4)));
    const step = width / Math.max(1, count);
    const stroke = Math.min(2, step / 2);
    let zeroPath = "";
    const path = Array.from({ length: count }, (_, index) => {
      const start = Math.floor(index * levels.length / count);
      const end = Math.floor((index + 1) * levels.length / count);
      let sumSquares = 0;
      for (const level of levels.subarray(start, end)) sumSquares += level * level;
      const amplitude = Math.sqrt(sumSquares / (end - start)) / 255;
      const height = 3 + amplitude * 27;
      const x = (index + 0.5) * step - stroke / 2;
      const y = (32 - height) / 2;
      zeroPath += `M${x.toFixed(2)} 14.5h${stroke}v3h-${stroke}z`;
      return `M${x.toFixed(2)} ${y.toFixed(2)}h${stroke}v${height.toFixed(2)}h-${stroke}z`;
    }).join("");
    return { path, zeroPath };
  }, [levels, width]);
  const total = progress?.total || 1;
  const loaded = Math.min(1, (progress?.received ?? 0) / total);
  const played = Math.min(loaded, (progress?.played ?? 0) / total);
  const canSeek = !!onSeek && !!progress?.total;
  const pointerPosition = (event: MouseEvent<SVGSVGElement>): number => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  };
  return (
    <div className="waveform" data-seekable={canSeek || undefined}>
      <svg
        ref={svg}
        viewBox={`0 0 ${width} 32`}
        preserveAspectRatio="none"
        role={canSeek ? "slider" : "img"}
        tabIndex={canSeek ? 0 : undefined}
        aria-label={canSeek ? messages.seekAudio : messages.waveformProgress(Math.round(played * 100), Math.round(loaded * 100))}
        aria-valuemin={canSeek ? 0 : undefined}
        aria-valuemax={canSeek ? total : undefined}
        aria-valuenow={canSeek ? progress?.played : undefined}
        aria-valuetext={canSeek ? formatDuration(progress?.played ?? 0) : undefined}
        onPointerEnter={event => { if (progress?.total) setHover(pointerPosition(event)); }}
        onPointerMove={event => { if (progress?.total) setHover(pointerPosition(event)); }}
        onPointerLeave={() => setHover(undefined)}
        onClick={event => { if (canSeek) onSeek!(pointerPosition(event) * total); }}
        onKeyDown={event => {
          if (!canSeek) return;
          const position = event.key === "Home" ? 0 : event.key === "End" ? total :
            event.key === "ArrowLeft" || event.key === "ArrowDown" ? (progress?.played ?? 0) - 5 :
            event.key === "ArrowRight" || event.key === "ArrowUp" ? (progress?.played ?? 0) + 5 : undefined;
          if (position === undefined) return;
          event.preventDefault();
          onSeek!(Math.max(0, Math.min(total, position)));
        }}
      >
        <defs>
          <clipPath id={`${id}-played`}>
            <rect width={played * width} height="32" />
          </clipPath>
          <clipPath id={`${id}-loaded`}>
            <rect x={played * width} width={Math.max(0, loaded - played) * width} height="32" />
          </clipPath>
          <clipPath id={`${id}-unloaded`}>
            <rect x={loaded * width} width={(1 - loaded) * width} height="32" />
          </clipPath>
        </defs>
        <path className="waveform-zero" clipPath={`url(#${id}-unloaded)`} d={zeroPath} />
        <path className="waveform-loaded" clipPath={`url(#${id}-loaded)`} d={path} />
        <path className="waveform-played" clipPath={`url(#${id}-played)`} d={path} />
      </svg>
      {!!progress?.total && hover !== undefined && (
        <>
          <span className="waveform-hover-line" style={{ left: `${hover * 100}%` }} aria-hidden="true" />
          <span className="waveform-hover-time" style={{ left: `clamp(24px, ${hover * 100}%, calc(100% - 24px))` }} aria-hidden="true">
            {formatDuration(hover * total)}
          </span>
        </>
      )}
    </div>
  );
}
