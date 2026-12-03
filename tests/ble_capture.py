# /// script
# requires-python = ">=3.12"
# dependencies = ["bleak==3.1.0", "sounddevice==0.5.6"]
# ///

import asyncio
import json
import struct
import sys
import time
import wave
from array import array
from collections.abc import Buffer
from pathlib import Path
from typing import Protocol

from bleak import BleakClient, BleakScanner

SERVICE = "83b90001-0c40-4b33-ae46-8a7b612bed12"
CONTROL = "83b90002-0c40-4b33-ae46-8a7b612bed12"
DATA = "83b90003-0c40-4b33-ae46-8a7b612bed12"
STATUS = "83b90004-0c40-4b33-ae46-8a7b612bed12"


class VerificationError(Exception):
    pass


class CaptureTime(Protocol):
    @property
    def currentTime(self) -> float: ...


async def verify(source: Path) -> None:
    with wave.open(str(source), "rb") as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (
            1,
            2,
            16000,
        ):
            raise VerificationError("Reference must be 16 kHz mono PCM16 WAV")
        pcm = audio.readframes(audio.getnframes())
    device = await BleakScanner.find_device_by_filter(
        lambda _device, advertisement: SERVICE in advertisement.service_uuids,
        timeout=10,
    )
    if device is None:
        raise VerificationError("BLE device not found")
    captured: list[bytes] = []
    capture_errors: list[str] = []

    async with BleakClient(device, timeout=15) as client:
        deadline = time.monotonic() + 20
        while not (await client.read_gatt_char(STATUS))[39]:
            if time.monotonic() > deadline:
                raise VerificationError("Link negotiation timed out")
            await asyncio.sleep(0.1)
        state = await client.read_gatt_char(STATUS)
        old_session = struct.unpack_from("<I", state, 4)[0]
        if state[1] in (1, 2, 3, 6):
            await client.write_gatt_char(
                CONTROL, struct.pack("<BI", 3, old_session), response=True
            )
        import sounddevice as sd

        def capture(
            data: Buffer, _frames: int, _time: CaptureTime, flags: sd.CallbackFlags
        ) -> None:
            captured.append(bytes(data))
            if flags:
                capture_errors.append(str(flags))

        with sd.RawInputStream(
            device="BridgeMic-" + (device.name or "")[-4:],
            samplerate=16000,
            channels=1,
            dtype="float32",
            callback=capture,
        ):
            await client.write_gatt_char(
                CONTROL, struct.pack("<BI", 1, len(pcm)), response=True
            )
            state = await client.read_gatt_char(STATUS)
            session = struct.unpack_from("<I", state, 4)[0]
            mtu = struct.unpack_from("<H", state, 36)[0]
            payload = min(480, ((mtu - 11) // 2) * 2)
            offset = 0
            armed = False
            started = time.monotonic()
            while offset < len(pcm):
                capacity = struct.unpack_from("<I", state, 24)[0]
                buffered = struct.unpack_from("<I", state, 20)[0]
                end = min(offset + payload * 24, offset + capacity - buffered, len(pcm))
                while offset < end:
                    size = min(payload, end - offset)
                    await client.write_gatt_char(
                        DATA,
                        struct.pack("<II", session, offset)
                        + pcm[offset : offset + size],
                        response=False,
                    )
                    offset += size
                deadline = time.monotonic() + 5
                while True:
                    state = await client.read_gatt_char(STATUS)
                    received = struct.unpack_from("<I", state, 12)[0]
                    if state[1] == 5 or state[3] or time.monotonic() > deadline:
                        raise VerificationError(
                            f"Transfer failed at {offset}: {state.hex()}"
                        )
                    if received == offset:
                        break
                    await asyncio.sleep(0.005)
                buffered = struct.unpack_from("<I", state, 20)[0]
                prefill = struct.unpack_from("<I", state, 28)[0]
                if not armed and buffered >= min(len(pcm), prefill):
                    await client.write_gatt_char(
                        CONTROL, struct.pack("<BI", 2, session), response=True
                    )
                    armed = True
                    print(
                        f"Playback started after {time.monotonic() - started:.2f}s; received={received}",
                        flush=True,
                    )
            transfer_seconds = time.monotonic() - started
            deadline = time.monotonic() + len(pcm) / 32000 + 5
            while state[1] != 4:
                state = await client.read_gatt_char(STATUS)
                if state[1] == 5 or time.monotonic() > deadline:
                    raise VerificationError(f"Playback failed: {state.hex()}")
                await asyncio.sleep(0.05)
            await asyncio.sleep(0.2)
    floats = b"".join(captured)
    expected = array("f", (sample / 32768 for sample in array("h", pcm))).tobytes()
    beginning = floats.find(expected[:8192])
    exact = beginning >= 0 and floats[beginning : beginning + len(expected)] == expected
    recorded = array(
        "h",
        (
            max(-32768, min(32767, round(sample * 32768)))
            for sample in array("f", floats)
        ),
    ).tobytes()
    output = Path("build/ble-capture.wav")
    with wave.open(str(output), "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        audio.writeframes(recorded)
    report = {
        "source": str(source),
        "source_bytes": len(pcm),
        "mtu": mtu,
        "transfer_seconds": transfer_seconds,
        "payload_KB_s": len(pcm) / transfer_seconds / 1000,
        "capture_bytes": len(recorded),
        "capture_errors": capture_errors,
        "source_offset": beginning,
        "exact_pcm_match": exact,
    }
    Path("build/ble-capture.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))
    if not exact or capture_errors:
        raise VerificationError("USB capture does not exactly match the reference PCM")


if __name__ == "__main__":
    asyncio.run(verify(Path(sys.argv[1])))
