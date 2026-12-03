import json
from base64 import b64encode
from pathlib import Path
from tempfile import TemporaryDirectory


build = Path("build")
args = json.loads((build / "flasher_args.json").read_text())
parts = [
    {
        "address": int(offset, 16),
        "data": b64encode((build / file).read_bytes()).decode("ascii"),
    }
    for offset, file in sorted(args["flash_files"].items(), key=lambda part: int(part[0], 16))
]
firmware = {
    "chip": args["extra_esptool_args"]["chip"],
    **args["flash_settings"],
    "parts": parts,
}
output = Path("web/dist/firmware.json")
with TemporaryDirectory(dir=output.parent) as directory:
    packaged = Path(directory) / output.name
    packaged.write_text(json.dumps(firmware, separators=(",", ":")))
    packaged.replace(output)
