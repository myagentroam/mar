#!/usr/bin/env bash
# Rebuild the Node ESM sync variant in a fresh directory, never in the SDK checkout.
set -euo pipefail
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Expected Linux x86_64' >&2; exit 1; }
recipe=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "$(realpath "${TMPDIR:-/tmp}")/mar-quickjs-XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
if [[ $# -gt 1 ]]; then echo 'Usage: bash rebuild.sh [offline-archive-directory]' >&2; exit 1; fi
if [[ $# == 1 ]]; then archives=$(realpath "$1"); fi
output=''
if [[ -n ${QUICKJS_OUTPUT_DIR:-} ]]; then output=$(realpath -m "$QUICKJS_OUTPUT_DIR"); fi
cd "$work"
export LC_ALL=C HOME="$work/home" XDG_CACHE_HOME="$work/home/.cache"
mkdir -p "$HOME" ffi bindings compiler runtime
cp "$recipe/"{atomics,cell}.patch .
cp "$recipe/quickjs.lock.json" .
node <<'JS'
const fs = require('node:fs');
const lock = require('./quickjs.lock.json');
const sources = Object.entries(lock.sources);
fs.writeFileSync('urls', sources.map(([name, s]) => `${name} ${s.url}\n`).join(''));
fs.writeFileSync('sources.sha256', `${lock.patchSha256}  atomics.patch\n${lock.cellPatchSha256}  cell.patch\n` +
  sources.map(([name, s]) => `${s.sha256}  ${name}\n`).join(''));
JS
while read -r name url; do
  if [[ $# == 1 ]]; then
    cp "$archives/$name" "$name"
  else
    curl -q -fsSL --proto '=https' --max-time 600 "$url" -o "$name"
  fi
done < urls
sha256sum -c sources.sha256
tar -xzf ffi.tar.gz --strip-components=1 -C ffi
mv ffi/vendor/quickjs ffi/vendor/unused-quickjs
mkdir ffi/vendor/quickjs
tar -xzf quickjs.tar.gz --strip-components=1 -C ffi/vendor/quickjs
tar -xzf bindings.tgz --strip-components=1 -C bindings
tar -xJf wasm-binaries.tar.xz --strip-components=1 -C compiler
patch -d ffi/vendor/quickjs -p1 --fuzz=0 --batch < atomics.patch
patch -d ffi/vendor/quickjs -p1 --fuzz=0 --batch < cell.patch

export EM_CONFIG="$work/compiler/env.config" EMCC_CORES=2 BINARYEN_CORES=2
sed "s|^NODE_JS = .*|NODE_JS = '$(command -v node)'|" compiler/emscripten_config > "$EM_CONFIG"
cc="$work/compiler/emscripten/emcc"
"$cc" --version | grep -F " $(node -p 'require("./quickjs.lock.json").emscripten')-"
variant=ffi/packages/variant-quickjs-wasmfile-release-sync
mkdir -p "$variant/build/wrapper"
# Use only the JS bindings from the npm archive, never its loader or WASM.
sed '/^\/\/# sourceMappingURL=/d' bindings/dist/ffi.mjs > runtime/ffi.mjs
node --input-type=module - "$variant/build/wrapper" <<'JS'
import fs from 'node:fs';
const source = fs.readFileSync('runtime/ffi.mjs', 'utf8');
const symbols = Array.from(source.matchAll(/\.cwrap\("(QTS_\w+)"/g), m => '_' + m[1]);
if (new Set(symbols).size !== 68) throw Error('Unexpected QuickJS ABI');
process.chdir(process.argv[2]);
fs.writeFileSync('symbols.json', JSON.stringify([...symbols, '_malloc', '_free', '_MAR_Parse', '_MAR_ParseJSON', '_MAR_CellBindings', '_MAR_ProxyCheck', '_MAR_CellJobs']));
for (const file of ['asyncify-remove', 'asyncify-imports']) fs.writeFileSync(file + '.json', '[]');
JS
make -C "$variant" -j2 EMCC="$cc" CFLAGS_ESM='-s EXPORT_ES6=1 -s ENVIRONMENT=node -s WASM_ASYNC_COMPILATION=0' MJS
cp "$variant"/dist/emscripten-module.{mjs,wasm} runtime/
# Emscripten still emits an async factory just for node:module, even with sync WASM.
sed -i -E '1s/^async function QuickJSRaw(.*)const \{createRequire:([a-zA-Z]+)\}=await import\("node:module"\);/import {createRequire as \2} from "node:module";function QuickJSRaw\1/' runtime/emscripten-module.mjs
cp "$recipe/runtime/"{index.mjs,NOTICE} runtime/
sha256sum runtime/*
node "$recipe/verify.mjs" "$work/runtime"
if [[ -n $output ]]; then
  mkdir "$output"
  cp runtime/* "$output/"
else
  for file in runtime/*; do cmp "$file" "$recipe/$file"; done
fi
