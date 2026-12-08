import json
from base64 import b64encode
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory


build = Path("build")
args = json.loads((build / "flasher_args.json").read_text())
version = json.loads((build / "project_description.json").read_text())["project_version"]
parts = [
    {
        "address": int(offset, 16),
        "data": b64encode((build / file).read_bytes()).decode("ascii"),
    }
    for offset, file in sorted(args["flash_files"].items(), key=lambda part: int(part[0], 16))
]
firmware = {
    "chip": args["extra_esptool_args"]["chip"],
    "version": version,
    **args["flash_settings"],
    "parts": parts,
}
output = Path("web/dist/firmware.json")
pico_build = build / "rp2040/pico"
pico = (pico_build / "micbridge_rp2040.uf2").read_bytes()
pico_version = next(
    line.split("=", 1)[1]
    for line in (pico_build / "CMakeCache.txt").read_text().splitlines()
    if line.startswith("CMAKE_PROJECT_VERSION:STATIC=")
)
if pico_version != version:
    raise SystemExit(f"Firmware version mismatch: ESP32-S3 {version}, Pico {pico_version}")
with TemporaryDirectory(dir=output.parent) as directory:
    packaged = Path(directory) / output.name
    packaged.write_text(json.dumps(firmware, separators=(",", ":")))
    packaged.replace(output)
    uf2 = Path(directory) / "micbridge-rp2040.uf2"
    uf2.write_bytes(pico)
    uf2.replace(output.with_name(uf2.name))
    metadata = Path(directory) / "firmware-version.json"
    versions = {"version": version, "pico": {"version": pico_version, "sha256": sha256(pico).hexdigest()}}
    metadata.write_text(json.dumps(versions, separators=(",", ":")))
    metadata.replace(output.with_name(metadata.name))
