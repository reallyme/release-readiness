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
buffa_version="$(node "$action/prepare.mjs" review "$workspace" "$work")"
if [[ "$GITHUB_REPOSITORY" != reallyme/agents ]]; then
  [[ "$buffa_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
fi
readonly buffa_version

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

install_buffa_plugins() {
  local plugin
  for plugin in reallyme-protoc-gen-buffa reallyme-protoc-gen-buffa-packaging; do
    cargo +1.100.1 install --root "$work" --locked --version "=$buffa_version" "$plugin"
  done
}

# Use the same pinned Buf release for the isolated contract workspaces.
if [[ "$GITHUB_REPOSITORY" == reallyme/authn || "$GITHUB_REPOSITORY" == reallyme/authz || "$GITHUB_REPOSITORY" == reallyme/ssi ]]; then
  case "$buf" in
    Linux-x86_64) buf_sha=fad1e38d6909bbb583a4da81d8c02a01046e2cd663bde7e337dd24277393764b ;;
    Darwin-arm64) buf_sha=f71b009ebd8530b12fd85b060c6c245e15d6e5110ccc8da48d8b6fa71e59330b ;;
  esac
  download bin/buf "https://github.com/bufbuild/buf/releases/download/v1.75.0/buf-$buf" "$buf_sha"
  chmod 755 bin/buf
  rustup toolchain install 1.100.1 --profile minimal --no-self-update
  install_buffa_plugins
  if [[ "$GITHUB_REPOSITORY" == reallyme/ssi ]]; then
    download crypto.crate "https://static.crates.io/crates/reallyme-crypto-proto/reallyme-crypto-proto-0.6.1.crate" \
      b1b1eb0b566090aea4569805337ffc47dae27df34731206c6c4da0783f381218
    tar -xzf crypto.crate reallyme-crypto-proto-0.6.1/proto
    rustup component add --toolchain 1.100.1 rustfmt
    ln -s "$(rustup which --toolchain 1.100.1 rustfmt)" bin/rustfmt
    ln -s "$(node -p 'process.execPath')" bin/node
    cargo +1.100.1 build --locked --manifest-path compiler/scripts/architecture/generator/Cargo.toml \
      --target-dir "$work/build" --bin generate_legacy_projections
    install -m 755 build/debug/generate_legacy_projections bin/
  elif [[ "$GITHUB_REPOSITORY" == reallyme/authz ]]; then
    cargo +1.100.1 install --root "$work" --locked --version '=0.9.0' connectrpc-codegen
    cargo +1.100.1 build --locked --manifest-path compiler/tools/connect-owned-codegen/Cargo.toml \
      --target-dir "$work/build" --bin protoc-gen-reallyme-connect-owned
    install -m 755 build/debug/protoc-gen-reallyme-connect-owned bin/
  else
    npm ci --prefix "$work/compiler/integrations/passkey" --ignore-scripts --no-audit --no-fund
    ln -s "$work/compiler/integrations/passkey/node_modules" node_modules
    rustup component add --toolchain 1.100.1 rustfmt
    ln -s "$(rustup which --toolchain 1.100.1 rustfmt)" bin/rustfmt
    ln -s "$(node -p 'process.execPath')" bin/node
    ln -s "$(command -v jq)" bin/jq
    ln -s "$(command -v python3)" bin/python3
    GOBIN="$work/bin" GOENV=off GOWORK=off GOSUMDB=sum.golang.org \
      go install github.com/the-protobuf-project/mcp/plugin/cmd/protoc-gen-mcp@v1.7.9
    go version -m bin/protoc-gen-mcp | grep -Fx $'\tmod\tgithub.com/the-protobuf-project/mcp\tv1.7.9\th1:q4bD9yf4znwQ/xqGoDH906vglWhLfTyC9pRlEJnVG9I='
    printf '%s\n' 'protobuf==7.37.1 --hash=sha256:4bd055200f6efc2ce1a7bdfc73c9849092b2c12b3a3f6be4d39cc1d1c4a7331d' > requirements.txt
    python3 -I -m pip install --isolated --only-binary=:all: --no-deps --platform any --require-hashes \
      --target "$work/python" -r requirements.txt
  fi
  exec node "$action/prepare.mjs" launch "$workspace" "$work"
fi

download bin/buf "https://github.com/bufbuild/buf/releases/download/v1.76.0/buf-$buf" "$buf_sha"
chmod 755 bin/buf
if [[ "$GITHUB_REPOSITORY" == reallyme/agents ]]; then
  # Install only from the reviewed lock in an external, fresh directory.
  npm ci --include=dev --ignore-scripts --no-audit --no-fund
  ln -s "$(node -p 'process.execPath')" bin/node
  ln -s "$(type -P dirname)" bin/dirname
  exec node "$action/prepare.mjs" launch "$workspace" "$work"
fi
rustup toolchain install 1.100.1 --profile minimal --component rustfmt --no-self-update
for tool in cargo cargo-fmt rustfmt rustc; do
  ln -s "$(rustup which --toolchain 1.100.1 "$tool")" "bin/$tool"
done
ln -s "$(node -p 'process.execPath')" bin/node
install_buffa_plugins
case "$GITHUB_REPOSITORY" in
  reallyme/rmdoc|reallyme/openid4vci|reallyme/openid4vp|reallyme/wallet)
    # Resolve only the utilities used by the reviewed build scripts. The
    # generator process receives this bin directory as its entire PATH.
    for tool in awk base64 bash cat cmp cp cut diff dirname find fold grep head mkdir mktemp mv od python3 rm rmdir sed sort tr wc xargs; do
      ln -s "$(type -P "$tool")" "bin/$tool"
    done
    bin/python3 -I -c 'import sys; sys.exit(sys.version_info < (3, 11))'
    if [[ "$GITHUB_REPOSITORY" != reallyme/rmdoc ]]; then
      download codec.crate "https://static.crates.io/crates/reallyme-codec-proto/reallyme-codec-proto-0.5.2.crate" \
        3270d70178dbcfd6a38915f3ec37967f559720f13ba666d2aaabb415072b50ad
      schema=reallyme/codec/v1/codec.proto
      mkdir -p codec/reallyme/codec/v1
      tar -xOzf codec.crate "reallyme-codec-proto-0.5.2/proto/$schema" > "codec/$schema"
    fi
    if [[ "$GITHUB_REPOSITORY" == reallyme/wallet ]]; then
      # Populate a fresh cache from the reviewed module and its b5 lock.
      # Do not allow a checkout-provided Buf config or cache to participate.
      (cd compiler && BUF_CACHE_DIR="$work/buf-cache" "$work/bin/buf" build -o "$work/wallet.binpb")
    fi
    exec node "$action/prepare.mjs" launch "$workspace" "$work"
    ;;
esac
if [[ "$GITHUB_REPOSITORY" == reallyme/platform ]]; then
  ln -s "$(command -v python3)" bin/python3
  ln -s "$(command -v jq)" bin/jq
  bin/python3 -I -c 'import sys; sys.exit(sys.version_info < (3, 11))'
  download connectrpc-0.9.1.crate "https://static.crates.io/crates/connectrpc/connectrpc-0.9.1.crate" \
    457cfa540c62e1b0b05db676cc9a9129162ad94d3a3eec6f2d19706c53acae7d
  download pnpm.tgz "https://registry.npmjs.org/pnpm/-/pnpm-12.25.1.tgz" \
    afbe1c8fc39c80df66d6ae92fb7454ef4849b51396dbdc0d21fd9c09680d6369
  tar -xzf pnpm.tgz
  cargo +1.100.1 install --root "$work" --locked --version '=0.9.0' connectrpc-codegen
  cargo +1.100.1 build --locked --manifest-path compiler/conformance/contracts/guarded-connect-codegen/Cargo.toml     --target-dir "$work/build" --bin protoc-gen-guarded-connect
  install -m 755 build/debug/protoc-gen-guarded-connect bin/
  worker="$work/compiler/kits/mcp/worker"
  node package/bin/pnpm.mjs --dir "$worker" install --frozen-lockfile --ignore-scripts
  ln -s "$worker/node_modules" node_modules
  exec node "$action/prepare.mjs" launch "$workspace" "$work"
fi

download protoc.zip "https://github.com/protocolbuffers/protobuf/releases/download/v37.0/protoc-37.0-$protoc.zip" "$protoc_sha"
unzip -q protoc.zip
chmod 755 bin/protoc
cp "$action/package.json" "$action/package-lock.json" .
npm ci --ignore-scripts --no-audit --no-fund
swift_revision=d872f9c7082449ce9319f7c427afc411422be4de
git init -q swift-protobuf
git -C swift-protobuf fetch --depth=1 https://github.com/apple/swift-protobuf.git "$swift_revision"
test "$(git -C swift-protobuf rev-parse FETCH_HEAD)" = "$swift_revision"
git -C swift-protobuf checkout --detach FETCH_HEAD
swift build --package-path swift-protobuf --configuration release --product protoc-gen-swift
install -m 755 swift-protobuf/.build/release/protoc-gen-swift bin/protoc-gen-swift
node "$action/prepare.mjs" launch "$workspace" "$work"
