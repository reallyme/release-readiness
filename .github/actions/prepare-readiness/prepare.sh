#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
# SPDX-License-Identifier: MIT OR Apache-2.0

set -euo pipefail
action="$(cd "$(dirname "$0")" && pwd -P)"
workspace="$(cd "${GITHUB_WORKSPACE:-$PWD}" && pwd -P)"
: "${GITHUB_ENV:?an environment file outside the repository is required}"
: "${RUNNER_TEMP:?an external runner directory is required}"
cd "$RUNNER_TEMP"
work="$(mktemp -d "$PWD/readiness.XXXXXXXX")"
cd "$work"
mkdir bin
unset NODE_OPTIONS NODE_PATH CARGO_ENCODED_RUSTFLAGS RUSTFLAGS RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER
node "$action/prepare.mjs" review "$workspace" "$work"

# Build outside the consumer tree so its npm, Swift and Cargo configuration
# cannot select the tools that verify its output.
case "$(uname -sm)" in
  "Linux x86_64")
    buf=Linux-x86_64
    buf_sha=a5207dc47826c273d84ce310b803e802c44d5de7d00e999ab3f240905696a0b8
    protoc=linux-x86_64
    protoc_sha=afa8f4004b4c8f446c03359258f6819d57bf061e6a92d5d52b42949a28c6ba88 ;;
  "Darwin arm64")
    buf=Darwin-arm64
    buf_sha=e911a56bc976944429e4435e754a7bcd2431354e797be622eeed891611f2664c
    protoc=osx-universal_binary
    protoc_sha=98cdf5b2aabb6f02648b21e2940faca114997da183c758411000654990d60fce ;;
  *) echo "Unsupported generator host" >&2; exit 1 ;;
esac

download() {
  curl --fail --location --proto '=https' --retry 3 --silent --show-error --output "$1" "$2"
  printf '%s  %s\n' "$3" "$1" | shasum -a 256 --check
}

download bin/buf "https://github.com/bufbuild/buf/releases/download/v1.76.0/buf-$buf" "$buf_sha"
download protoc.zip "https://github.com/protocolbuffers/protobuf/releases/download/v37.0/protoc-37.0-$protoc.zip" "$protoc_sha"
unzip -q protoc.zip
chmod 755 bin/buf bin/protoc
cp "$action/package.json" "$action/package-lock.json" .
npm ci --ignore-scripts --no-audit --no-fund
rustup toolchain install 1.100.1 --profile minimal --component rustfmt --no-self-update
for tool in cargo cargo-fmt rustfmt rustc; do
  ln -s "$(rustup which --toolchain 1.100.1 "$tool")" "bin/$tool"
done
ln -s "$(node -p 'process.execPath')" bin/node
for plugin in reallyme-protoc-gen-buffa reallyme-protoc-gen-buffa-packaging; do
  cargo +1.100.1 install --root "$work" --locked --version '=0.1.5' "$plugin"
done
swift_revision=d872f9c7082449ce9319f7c427afc411422be4de
git init -q swift-protobuf
git -C swift-protobuf fetch --depth=1 https://github.com/apple/swift-protobuf.git "$swift_revision"
test "$(git -C swift-protobuf rev-parse FETCH_HEAD)" = "$swift_revision"
git -C swift-protobuf checkout --detach FETCH_HEAD
swift build --package-path swift-protobuf --configuration release --product protoc-gen-swift
install -m 755 swift-protobuf/.build/release/protoc-gen-swift bin/protoc-gen-swift
node "$action/prepare.mjs" launch "$workspace" "$work"
