#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
PATH="$HOME/.blood/bin:$PATH"
gunzip -kf city.bin.gz skyline.bin.gz
blood check
blood test --engine native
BLOOD_WASM_LD="$PWD/wasm-ld-imports.sh" blood build world --emit cdylib --target wasm32-unknown-unknown -o world.wasm
