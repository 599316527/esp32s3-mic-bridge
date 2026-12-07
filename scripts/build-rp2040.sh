#!/bin/sh
set -eu

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
board=${1:-pico}
image=micbridge-pico-sdk:2.2.0
docker build -t "$image" "$project_dir/rp2040"
exec docker run --rm \
    --mount "type=bind,src=$project_dir,dst=/project" \
    -w /project -u "$(id -u):$(id -g)" "$image" sh -c '
        set -eu
        output="build/rp2040/$1"
        cmake -S rp2040 -B "$output" -G Ninja -DPICO_BOARD="$1" -DCMAKE_BUILD_TYPE=Release
        cmake --build "$output"
        printf "%s\n" "$output/micbridge_rp2040.uf2"
    ' micbridge-build "$board"
