#!/bin/sh
# Builds the addon's library for web exports of Godot 4.3 without threads.
# Needs rustup, Emscripten 3.1.74 on PATH, libclang, and GODOT4_BIN set to a Godot 4.3 binary.
set -eu
cd "$(dirname "$0")/.."

# Later nightlies dropped the emscripten-wasm-eh option, which Godot 4.3's templates need off.
toolchain=nightly-2025-11-01
target=wasm32-unknown-emscripten

emcc --version | head -n 1 | grep -q ' 3\.1\.74' || { echo "Emscripten 3.1.74 is needed" >&2; exit 1; }
: "${GODOT4_BIN:?set it to a Godot 4.3 binary}"
rustup toolchain install "$toolchain" --profile minimal --component rust-src --target "$target" --no-self-update

# Compiling anything makes Emscripten lay out its headers, which the bindings are read from.
probe=$(mktemp -d)
trap 'rm -rf "$probe"' EXIT
echo 'int main(void) { return 0; }' >"$probe/probe.c"
emcc -c "$probe/probe.c" -o "$probe/probe.o"
sysroot=$(em-config CACHE)/sysroot
export BINDGEN_EXTRA_CLANG_ARGS_wasm32_unknown_emscripten="--sysroot=$sysroot -isystem $sysroot/include -fvisibility=default"

export RUSTFLAGS="-C link-args=-sSIDE_MODULE=2 \
-C llvm-args=-enable-emscripten-cxx-exceptions=0 \
-Z default-visibility=hidden \
-Z link-native-libraries=no \
-Z emscripten-wasm-eh=false"
cargo "+$toolchain" build --locked --release -p track-layout-godot -Zbuild-std --target "$target"
