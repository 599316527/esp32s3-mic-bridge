import { useLayoutEffect, useRef, useState } from "react";

export function FileName({ name, id, className = "" }: { name: string; id?: string; className?: string }) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [display, setDisplay] = useState(name);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!container || !measure) return;

    const resize = () => {
      const width = container.getBoundingClientRect().width;
      const fits = (text: string) => {
        measure.dataset.text = text;
        return measure.getBoundingClientRect().width <= width;
      };

      if (fits(name)) {
        setDisplay(name);
        return;
      }

      const characters = Array.from(
        new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name),
        ({ segment }) => segment,
      );
      let shortened = "…";
      let min = 2;
      let max = characters.length - 1;
      while (min <= max) {
        const count = Math.floor((min + max) / 2);
        const start = characters.slice(0, Math.ceil(count / 2)).join("");
        const end = characters.slice(-Math.floor(count / 2)).join("");
        const candidate = `${start}…${end}`;
        if (fits(candidate)) {
          shortened = candidate;
          min = count + 1;
        } else {
          max = count - 1;
        }
      }
      setDisplay(shortened);
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [name]);

  const shortened = display !== name;
  return (
    <span ref={containerRef} id={id} className={`relative block min-w-0 overflow-hidden whitespace-nowrap ${className}`} title={name}>
      <span aria-hidden={shortened || undefined}>{display}</span>
      {shortened && <span className="sr-only">{name}</span>}
      <span ref={measureRef} className="invisible absolute left-0 w-max before:content-[attr(data-text)]" aria-hidden="true" />
    </span>
  );
}
