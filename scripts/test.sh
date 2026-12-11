#!/bin/sh
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
docker run --rm --mount "type=bind,src=$project_dir,dst=/project" -w /project \
    espressif/idf:v5.5.1 sh -c \
    'cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Imain main/stream_core.c tests/stream_core_test.c -o /tmp/stream-core-test && /tmp/stream-core-test &&
     cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Imain main/stream_core.c main/offline_audio.c tests/offline_audio_test.c -o /tmp/offline-audio-test && /tmp/offline-audio-test &&
     cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Imain main/stream_core.c main/stream_opus.c tests/stream_opus_test.c -o /tmp/stream-opus-test && /tmp/stream-opus-test'
docker run --rm --mount "type=bind,src=$project_dir/web,dst=/web" -w /web \
    -u "$(id -u):$(id -g)" -e BUN_INSTALL_CACHE_DIR=/tmp/bun \
    oven/bun:1.3.5 sh -c 'bun install --frozen-lockfile && bun test'
