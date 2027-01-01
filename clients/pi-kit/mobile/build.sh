#!/usr/bin/env bash
# Build the isolated WSL desktop transport and x86_64 emulator library.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
out=${1:?Supply a private output directory outside the checkout}
mkdir -p "$out"
out=$(realpath "$out")
compiler="${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME}/toolchains/llvm/prebuilt/linux-x86_64/bin/x86_64-linux-android26-clang"
test -x "$compiler"
go mod verify
go build -mod=readonly -tags ts_omit_logtail -o "$out/host" ./cmd/host
GOOS=android GOARCH=amd64 CGO_ENABLED=1 CC="$compiler" \
 go build -mod=readonly -tags ts_omit_logtail -buildmode=c-shared -ldflags="-s -w" -o "$out/libsimnet.so" ./cmd/android
