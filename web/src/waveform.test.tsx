import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Waveform } from "./waveform";

test.each([
  { received: 0, played: 0, playedWidth: 0, loadedWidth: 0 },
  { received: 25, played: 5, playedWidth: 0.05, loadedWidth: 0.2 },
  { received: 100, played: 50, playedWidth: 0.5, loadedWidth: 0.5 },
  { received: 25, played: 30, playedWidth: 0.25, loadedWidth: 0 },
])("waveform uses zero amplitude outside the received range ($received loaded, $played played)", ({ received, played, playedWidth, loadedWidth }) => {
  const markup = renderToStaticMarkup(<Waveform levels={Uint8Array.of(100, 200, 0, 0)}
    progress={{ received, played, total: 100, underrun: false }} />);
  expect(markup).not.toContain("waveform-base");
  expect(markup).toContain(`<rect width="${playedWidth}" height="32"`);
  expect(markup).toContain(`<rect x="${playedWidth}" width="${loadedWidth}" height="32"`);
  expect(markup).toContain(`<rect x="${received / 100}" width="${1 - received / 100}" height="32"`);
  const paths = markup.match(/<path\b[^>]*>/g)!;
  expect(paths).toHaveLength(3);
  for (const path of paths) expect(path).toContain("clip-path=");
  const zero = paths.find(path => path.includes('class="waveform-zero"'))!;
  expect(zero).toContain('-unloaded)');
  expect(zero).toContain('d="M0.25 14.5h0.5v3h-0.5z"');
});

test("waveform shows zero amplitude until preload progress is available", () => {
  const markup = renderToStaticMarkup(<Waveform levels={Uint8Array.of(255, 255)} progress={undefined} />);
  expect(markup).not.toContain("waveform-base");
  expect(markup).toContain('<rect width="0" height="32"');
  expect(markup).toContain('<rect x="0" width="0" height="32"');
  expect(markup).toContain('<rect x="0" width="1" height="32"');
  expect(markup).toContain('d="M0.25 14.5h0.5v3h-0.5z"');
});

test("a seekable waveform exposes the current position and full duration", () => {
  const markup = renderToStaticMarkup(<Waveform levels={Uint8Array.of(100, 200)}
    progress={{ received: 30, played: 10, total: 100, underrun: false }} onSeek={() => {}} />);
  expect(markup).toContain('role="slider"');
  expect(markup).toContain('tabindex="0"');
  expect(markup).toContain('aria-valuenow="10"');
  expect(markup).toContain('aria-valuemax="100"');
});

test("a waveform without a known duration does not offer seeking", () => {
  const markup = renderToStaticMarkup(<Waveform levels={Uint8Array.of(0)} progress={undefined} onSeek={() => {}} />);
  expect(markup).toContain('role="img"');
  expect(markup).not.toContain('role="slider"');
});
