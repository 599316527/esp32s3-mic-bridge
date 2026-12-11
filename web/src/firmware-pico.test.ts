import { expect, spyOn, test } from "bun:test";
import { decodePicoUf2, flashPicoFirmware } from "./firmware-pico";
import { picoBootDevice } from "./firmware-version";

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

test.each([false, true])("erases the selected flash range before programming (full erase = %s)", async eraseAll => {
  const start = 0x10000000;
  const storage = new Uint8Array(2 * 1024 * 1024).fill(0x42);
  const operations: number[] = [];
  let address = 0;
  let size = 0;
  let opcode = 0;
  let opened = false;
  const device = {
    ...picoBootDevice,
    configuration: { interfaces: [{ interfaceNumber: 1, alternate: {
      interfaceClass: 0xff, endpoints: [{ direction: "in", type: "bulk", endpointNumber: 1 },
        { direction: "out", type: "bulk", endpointNumber: 2 }],
    } }] },
    async open() { opened = true; },
    async close() { opened = false; },
    get opened() { return opened; },
    claimInterface: async () => {},
    controlTransferOut: async () => ({ status: "ok" }),
    async transferOut(_endpoint: number, data: Uint8Array<ArrayBuffer>) {
      if (data.length === 32) {
        const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
        opcode = header.getUint8(8);
        address = header.getUint32(16, true) - start;
        size = header.getUint32(20, true);
        operations.push(opcode);
        if (opcode === 3) storage.fill(0xff, address, address + size);
      } else if (opcode === 5) {
        storage.set(data, address);
      }
      return { status: "ok", bytesWritten: data.length };
    },
    transferIn: async () => ({
      status: "ok",
      data: opcode === 0x84 ? new DataView(storage.buffer, address, size) : new DataView(new ArrayBuffer(0)),
    }),
  } as unknown as USBDevice;
  const uf2 = picoImage();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", uf2));
  const sha256 = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response(uf2));
  const phases: string[] = [];
  try {
    await flashPicoFirmware(device, { version: "0.2.14", sha256 }, progress => phases.push(progress.phase), eraseAll);
  } finally {
    fetch.mockRestore();
  }

  expect(operations).toEqual([1, 6, 3, 5, 0x84, 2]);
  expect(phases).toEqual(["connecting", ...(eraseAll ? ["erasing"] : []), "writing", "writing", "verifying"]);
  expect(storage.slice(0, 512)).toEqual(decodePicoUf2(uf2));
  expect(storage[4095]).toBe(0xff);
  expect(storage[4096]).toBe(eraseAll ? 0xff : 0x42);
  expect(storage.at(-1)).toBe(eraseAll ? 0xff : 0x42);
});
