import { expect, test } from "bun:test";
import { decodeStatus, ProtocolError } from "./api";

test("decodes acknowledged BLE progress using little endian fields and the view offset", () => {
  const wire = Buffer.from("050100000200000000000800003b000000000000003b000000004000007701000000000005020001", "hex");
  const status = decodeStatus(new DataView(wire.buffer, wire.byteOffset, wire.byteLength));
  expect([status.session, status.state, status.total, status.received, status.played,
    status.buffered, status.capacity, status.prefill, status.mtu, status.link_ready, status.sampleRate])
    .toEqual([2, "buffering", 524288, 15104, 0, 15104, 4194304, 96000, 517, true, 16000]);
});

test("rejects an old capture-gated protocol and truncated status before interpreting progress", () => {
  const old = new DataView(new ArrayBuffer(40));
  old.setUint8(0, 1);
  expect(() => decodeStatus(old)).toThrow(ProtocolError);
  expect(() => decodeStatus(new DataView(new ArrayBuffer(39)))).toThrow(ProtocolError);
});
