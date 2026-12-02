#!/bin/sh
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec docker run --rm -p 127.0.0.1:18765:8080 \
    --mount "type=bind,src=$project_dir/web/dist,dst=/web,readonly" -w /web \
    espressif/idf:v5.5.1 python3 -m http.server 8080
