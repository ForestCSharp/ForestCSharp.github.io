#!/usr/bin/env sh
# Check, test and rebuild world.wasm. Needs Blood (https://blood-lang.org) and wasm-ld (brew install lld).
set -eu
cd "$(dirname "$0")"
PATH="$HOME/.blood/bin:$PATH"
gunzip -kf city.bin.gz # The tests read it.
blood check
blood test --engine native
BLOOD_WASM_LD="$PWD/wasm-ld-imports.sh" blood build world --emit cdylib --target wasm32-unknown-unknown -o world.wasm
