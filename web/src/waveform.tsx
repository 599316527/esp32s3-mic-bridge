import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TrackProgress } from "./track-stream";
import { messages } from "./i18n";

type WaveformProps = { levels: Uint8Array; progress: TrackProgress | undefined };

export function Waveform({ levels, progress }: WaveformProps) {
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(1);
  useLayoutEffect(() => {
    const element = svg.current;
    if (!element) return;
    const measure = () => setWidth(Math.max(1, element.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const path = useMemo(() => {
    const count = Math.min(levels.length, Math.max(1, Math.floor(width / 4)));
    const step = width / Math.max(1, count);
    const stroke = Math.min(2, step / 2);
    return Array.from({ length: count }, (_, index) => {
      const start = Math.floor(index * levels.length / count);
      const end = Math.floor((index + 1) * levels.length / count);
      let sumSquares = 0;
      for (const level of levels.subarray(start, end)) sumSquares += level * level;
      const amplitude = Math.sqrt(sumSquares / (end - start)) / 255;
      const height = 3 + amplitude * 27;
      const x = (index + 0.5) * step - stroke / 2;
      const y = (32 - height) / 2;
      return `M${x.toFixed(2)} ${y.toFixed(2)}h${stroke}v${height.toFixed(2)}h-${stroke}z`;
    }).join("");
  }, [levels, width]);
  const total = progress?.total || 1;
  const played = Math.min(1, (progress?.played ?? 0) / total);
  const loaded = Math.min(1, (progress?.received ?? 0) / total);
  return (
    <div className="waveform">
      <svg
        ref={svg}
        viewBox={`0 0 ${width} 32`}
        preserveAspectRatio="none"
        role="img"
        aria-label={messages.waveformProgress(Math.round(played * 100), Math.round(loaded * 100))}
      >
        <defs>
          <clipPath id={`${id}-played`}>
            <rect width={played * width} height="32" />
          </clipPath>
          <clipPath id={`${id}-loaded`}>
            <rect x={played * width} width={Math.max(0, loaded - played) * width} height="32" />
          </clipPath>
        </defs>
        <path className="waveform-base" d={path} />
        <path className="waveform-loaded" clipPath={`url(#${id}-loaded)`} d={path} />
        <path className="waveform-played" clipPath={`url(#${id}-played)`} d={path} />
      </svg>
    </div>
  );
}
