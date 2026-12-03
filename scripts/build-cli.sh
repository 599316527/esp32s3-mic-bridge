#!/bin/sh
set -eu

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
mkdir -p "$project_dir/build"
cd "$project_dir/cli"
case "${1:-darwin}" in
    darwin)
        if [ "$(uname -s)" != Darwin ]; then
            printf '%s\n' 'Build the macOS CLI on macOS with the Xcode command line tools.' >&2
            exit 1
        fi
        output="$project_dir/build/micbridge"
        CGO_ENABLED=1 go build -trimpath -o "$output" .
        ;;
    windows)
        output="$project_dir/build/micbridge.exe"
        CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o "$output" .
        ;;
    *)
        printf '%s\n' 'Usage: sh scripts/build-cli.sh [darwin|windows]' >&2
        exit 2
        ;;
esac
printf '%s\n' "$output"
