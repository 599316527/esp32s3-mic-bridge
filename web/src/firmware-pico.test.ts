import { expect, test } from "bun:test";
import { decodePicoUf2 } from "./firmware-pico";

function picoImage(): ArrayBuffer {
  const buffer = new ArrayBuffer(1024);
  for (const index of [0, 1]) {
    const block = new DataView(buffer, index * 512, 512);
    const header = [0x0a324655, 0x9e5d5157, 0x2000, 0x10000000 + index * 256, 256, index, 2, 0xe48bff56];
    header.forEach((value, word) => block.setUint32(word * 4, value, true));
    block.setUint32(508, 0x0ab16f30, true);
    new Uint8Array(buffer, index * 512 + 32, 256).fill(index + 1);
  }
  return buffer;
}

test("extracts contiguous flash pages from an RP2040 UF2", () => {
  const expected = Uint8Array.from({ length: 512 }, (_, byte) => byte < 256 ? 1 : 2);
  expect(decodePicoUf2(picoImage())).toEqual(expected);
});

test.each([
  { label: "another chip family", offset: 28, value: 0xe48bff59 },
  { label: "a different flash address", offset: 512 + 12, value: 0x10001000 },
  { label: "an invalid block count", offset: 24, value: 1 },
])("rejects UF2 with $label", ({ offset, value }) => {
  const buffer = picoImage();
  new DataView(buffer).setUint32(offset, value, true);
  expect(() => decodePicoUf2(buffer)).toThrow();
});
