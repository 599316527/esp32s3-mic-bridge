#!/bin/sh
set -eu

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
if [ "$#" -eq 0 ]; then
    set -- build
fi

docker run --rm \
    --mount "type=bind,src=$project_dir/web,dst=/web" \
    -w /web -u "$(id -u):$(id -g)" -e BUN_INSTALL_CACHE_DIR=/tmp/bun \
    oven/bun:1.3.5 sh -c 'bun install --frozen-lockfile && bun run build'

docker run --rm \
    --mount "type=bind,src=$project_dir,dst=/project" \
    -w /project \
    -u "$(id -u):$(id -g)" \
    -e HOME=/tmp \
    -e IDF_TARGET=esp32s3 \
    espressif/idf:v5.5.1 idf.py -D SDKCONFIG=/project/build/sdkconfig.ble "$@"

for action do
    case "$action" in
        build|all)
            sh "$project_dir/scripts/build-sticks3.sh"
            sh "$project_dir/scripts/build-rp2040.sh"
            exec docker run --rm \
                --mount "type=bind,src=$project_dir,dst=/project" \
                -w /project -u "$(id -u):$(id -g)" -e HOME=/tmp \
                espressif/idf:v5.5.1 python3 scripts/package-firmware.py
            ;;
    esac
done
