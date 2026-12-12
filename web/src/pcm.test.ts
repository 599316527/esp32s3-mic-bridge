import { describe, expect, test } from "bun:test";
import { AudioFileError, encodePCM16 } from "./pcm";

describe("PCM16 encoder", () => {
  test("preserves signed PCM endpoints and little endian bytes", () => {
    const result = encodePCM16([new Float32Array([-1, -0.5, 0, 0.5, 1])]);
    expect([...new Uint8Array(result)]).toEqual([0, 128, 0, 192, 0, 0, 0, 64, 255, 127]);
  });

  test("downmixes opposite stereo channels without changing sample count", () => {
    const result = encodePCM16([new Float32Array([0.5, -1, 1]), new Float32Array([-0.5, 1, -1])]);
    expect([...new Int16Array(result)]).toEqual([0, 0, 0]);
  });

  test("interleaves left and right samples and duplicates mono for stereo output", () => {
    const left = new Float32Array([0.5, 0.25]);
    const right = new Float32Array([-0.5, 0]);
    expect([...new Int16Array(encodePCM16([left, right], 2))]).toEqual([16384, -16384, 8192, 0]);
    expect([...new Int16Array(encodePCM16([left], 2))]).toEqual([16384, 16384, 8192, 8192]);
  });

  test("rejects malformed audio instead of generating corrupt samples", () => {
    for (const channels of [[], [new Float32Array()], [new Float32Array([NaN])],
      [new Float32Array([0, 1]), new Float32Array([0])]]) {
      expect(() => encodePCM16(channels)).toThrow(AudioFileError);
    }
  });
});
