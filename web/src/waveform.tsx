import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AudioStatus } from "./api";
import { messages } from "./i18n";

type WaveformProps = { peaks: Uint8Array; status: AudioStatus | undefined };

export function Waveform({ peaks, status }: WaveformProps) {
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
    const count = Math.max(1, Math.min(peaks.length, Math.floor(width / 4)));
    const step = width / count;
    const stroke = Math.min(2, step / 2);
    return Array.from({ length: count }, (_, index) => {
      const start = Math.floor(index * peaks.length / count);
      const end = Math.floor((index + 1) * peaks.length / count);
      let peak = 0;
      for (const value of peaks.subarray(start, end)) peak = Math.max(peak, value);
      const height = 3 + peak / 255 * 27;
      const x = (index + 0.5) * step - stroke / 2;
      const y = (32 - height) / 2;
      return `M${x.toFixed(2)} ${y.toFixed(2)}h${stroke}v${height.toFixed(2)}h-${stroke}z`;
    }).join("");
  }, [peaks, width]);
  const total = Math.max(1, status?.total ?? 0);
  const played = Math.min(1, (status?.played ?? 0) / total);
  const loaded = Math.min(1, (status?.received ?? 0) / total);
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
