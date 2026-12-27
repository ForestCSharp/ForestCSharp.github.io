#!/bin/sh
# world.js supplies the extern services, so leave them undefined. In package.blood this flag would break the native test link.
exec wasm-ld --allow-undefined "$@"
