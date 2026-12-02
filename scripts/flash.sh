#!/bin/sh
set -eu

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
port=${1:-/dev/cu.wchusbserial5D330483301}
cd "$project_dir/build"
exec "$project_dir/.venv/bin/python" -m esptool \
    --chip esp32s3 --port "$port" --baud 460800 \
    write-flash @flash_args
