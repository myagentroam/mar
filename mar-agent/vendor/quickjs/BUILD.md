# QuickJS WASM for Code Mode

The SDK ships `runtime/` as one unit. It is a synchronous Node ESM variant, not a separate npm package. The worker still owns the guest context, job queue and resource limits. The SDK build runs `node vendor/quickjs/verify.mjs` locally; neither installation nor the normal build needs the C toolchain.

`quickjs.lock.json` pins the runtime revision, core ABI, source archives, Linux toolchain, local patches and runtime SHA-256 digests. QuickJS `1ec58aa` awaits async iterator `return()` on early loop exit. `atomics.patch` only guards the declaration and teardown of Atomics waiters when `CONFIG_ATOMICS` is disabled by Emscripten. `cell.patch` adds opt-in raw string expressions and a compile-only `_MAR_Parse` export. Both use the same parser. `_MAR_ParseJSON` borrows NUL-terminated UTF-8 and returns an owned FFI value, including exceptions. The Node loader uses synchronous WASM initialization and a static `createRequire` import so history projection needs no async boundary. The `@jitl` archive supplies the JS FFI table, not the old WASM. `runtime/index.mjs` and `runtime/NOTICE` are maintained inputs; the other three runtime files are generated.

## Reproduce from the SDK directory

Use Linux x86_64 with Bash, curl, GNU coreutils, sed, tar, gzip, xz, patch, GNU Make, Python 3, Node.js and a JRE for Closure. The reference build used Node 24.15.0, GNU Make 4.4.1, Python 3.14.4 and OpenJDK 8. Use a temporary path without spaces.

```sh
pnpm quickjs:rebuild
# Offline: provide a directory containing the four archives named in the lock.
bash vendor/quickjs/rebuild.sh /path/to/archives
```

The first command downloads about 347 MB. Both modes verify all archives before extraction, compile in a fresh temporary directory, verify the digests and compare the results byte for byte with `runtime/`. Temporary files are removed on exit. To recover generated files instead of comparing with the checkout, set `QUICKJS_OUTPUT_DIR` to a **new** directory under an existing parent. The script only exports verified bytes and never replaces existing files.

## Change the pin

Review upstream changes, the FFI exports and both patches together. Update the source pins, patch, runtime revision and notices, keeping the core version aligned with `package.json`. Inspect the generated files and record their new hashes in the lock before replacing the bundle. Rebuild independently and run:

```sh
pnpm build
pnpm exec vitest run --config vitest.config.ts test/unit/code-mode-engine.test.ts test/unit/code-mode.test.ts
npm pack --dry-run --ignore-scripts
```

Only `runtime/` should appear under `vendor/` in the package. Keep the engine, loader, FFI, entry point and third-party notices together. Do not publish a separate variant or switch to the upstream prebuilt engine without checking async iterator cleanup, worker isolation and resource limits.
