#!/bin/sh
set -eu

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec docker run --rm \
    --mount "type=bind,src=$project_dir,dst=/project" -w /project \
    -u "$(id -u):$(id -g)" -e HOME=/tmp -e IDF_TARGET=esp32s3 \
    espressif/idf:v5.5.1 idf.py -B build/sticks3 \
    -D SDKCONFIG=/project/build/sticks3/sdkconfig \
    -D 'SDKCONFIG_DEFAULTS=sdkconfig.defaults;sdkconfig.sticks3' build
