#!/bin/bash
# libvmaf to WebAssembly (pthreads + SIMD128), written to src/stream/encoder/vmaf/vmaf.{mjs,wasm}.
# Needs git and python3; emsdk, meson and ninja are fetched into $WORK.
set -euo pipefail
LIBVMAF=v3.2.0
EMSDK=6.0.13
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../../src/stream/encoder/vmaf"
WORK="${WORK:-${TMPDIR:-/tmp}/beeframe-vmaf}"
mkdir -p "$WORK" && cd "$WORK"
[ -d emsdk ] || git clone --depth 1 https://github.com/emscripten-core/emsdk
emsdk/emsdk install "$EMSDK" && emsdk/emsdk activate "$EMSDK"
[ -x venv/bin/ninja ] || { python3 -m venv venv && venv/bin/pip install meson==1.12.1 ninja==1.13.0; }
[ -d "vmaf-$LIBVMAF" ] || git -c advice.detachedHead=false clone --depth 1 --branch "$LIBVMAF" https://github.com/Netflix/vmaf "vmaf-$LIBVMAF"
source emsdk/emsdk_env.sh >/dev/null 2>&1
export PATH="$WORK/venv/bin:$PATH"
flags="-O3 -D_GNU_SOURCE -msimd128 -pthread"
rm -rf build
meson setup build "vmaf-$LIBVMAF/libvmaf" --cross-file "$here/wasm32.cross" --buildtype=release --default-library=static \
  -Dbuilt_in_models=true -Denable_avx512=false -Denable_asm=false -Denable_float=true \
  -Denable_tools=false -Denable_tests=false -Denable_docs=false -Dc_args="$flags" -Dcpp_args="$flags"
ninja -C build
emcc $flags -c "$here/shim.c" -I "vmaf-$LIBVMAF/libvmaf/include" -I build/include -o build/shim.o
# The worker pool is sized when the module is instantiated (`threads`), since a pthread started after the main
# thread blocks in libvmaf would never be handed its worker.
em++ $flags build/shim.o build/src/libvmaf.a -o "$out/vmaf.mjs" \
  -sMODULARIZE -sEXPORT_ES6 -sALLOW_MEMORY_GROWTH -sENVIRONMENT=node -sPTHREAD_POOL_SIZE=Module.threads \
  -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=wasmMemory,stringToNewUTF8
ls -l "$out"
