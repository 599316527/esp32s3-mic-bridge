import json
import subprocess
import sys
from base64 import b64encode
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory


build = Path("build")
esp_builds = {
    "esp32s3": (build, "16MB", "firmware.json"),
    "sticks3": (build / "sticks3", "8MB", "firmware-sticks3.json"),
}
esp_firmware = {}
for board, (directory, flash_size, _) in esp_builds.items():
    args = json.loads((directory / "flasher_args.json").read_text())
    if args["flash_settings"]["flash_size"] != flash_size:
        raise SystemExit(f"Expected {flash_size} of flash for {board}")
    esp_firmware[board] = {
        "chip": args["extra_esptool_args"]["chip"],
        "version": json.loads((directory / "project_description.json").read_text())["project_version"],
        **args["flash_settings"],
        "parts": [
            {
                "address": int(offset, 16),
                "data": b64encode((directory / file).read_bytes()).decode("ascii"),
            }
            for offset, file in sorted(args["flash_files"].items(), key=lambda part: int(part[0], 16))
        ],
    }

pico_build = build / "rp2040/pico"
pico = (pico_build / "micbridge_rp2040.uf2").read_bytes()
pico_version = next(
    line.split("=", 1)[1]
    for line in (pico_build / "CMakeCache.txt").read_text().splitlines()
    if line.startswith("CMAKE_PROJECT_VERSION:STATIC=")
)
version = esp_firmware["esp32s3"]["version"]
sticks3_version = esp_firmware["sticks3"]["version"]
if version != sticks3_version or version != pico_version:
    raise SystemExit(f"Firmware version mismatch: ESP32-S3 {version}, StickS3 {sticks3_version}, Pico {pico_version}")

web = Path("web/dist")
release = build / f"release-v{version}"
release.mkdir(exist_ok=True)
with TemporaryDirectory(dir=web) as directory:
    staged = Path(directory)
    for board, (build_dir, _, filename) in esp_builds.items():
        (staged / filename).write_text(json.dumps(esp_firmware[board], separators=(",", ":")))
        merged = staged / f"micbridge-firmware-{board}-v{version}.bin"
        subprocess.run(
            [sys.executable, "-m", "esptool", "--chip", "esp32s3", "merge_bin",
             "-o", str(merged.resolve()), "@flash_args"],
            cwd=build_dir, check=True,
        )
    release_uf2 = staged / f"micbridge-firmware-rp2040-v{version}.uf2"
    release_uf2.write_bytes(pico)
    (staged / "micbridge-rp2040.uf2").write_bytes(pico)
    metadata = staged / "firmware-version.json"
    versions = {
        "version": version,
        "sticks3": {"version": sticks3_version},
        "pico": {"version": pico_version, "sha256": sha256(pico).hexdigest()},
    }
    metadata.write_text(json.dumps(versions, separators=(",", ":")))
    for asset in staged.glob("micbridge-firmware-*"):
        asset.replace(release / asset.name)
    for asset in staged.iterdir():
        if asset != metadata:
            asset.replace(web / asset.name)
    metadata.replace(web / metadata.name)
