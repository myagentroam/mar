# QuickJS WASM for Code Mode

The SDK ships `runtime/` as one unit. It is a synchronous Node ESM variant, not a separate npm package. The worker still owns the guest context, job queue and resource limits. The SDK build runs `node vendor/quickjs/verify.mjs` locally; neither installation nor the normal build needs the C toolchain.

`quickjs.lock.json` pins the runtime revision, core ABI, source archives, Linux toolchain, local patches and runtime SHA-256 digests. QuickJS `1cbb32a` awaits async iterator `return()` on early loop exit. `atomics.patch` only guards the declaration and teardown of Atomics waiters when `CONFIG_ATOMICS` is disabled by Emscripten. `cell.patch` adds opt-in raw string expressions and a compile-only `_MAR_Parse` export. Both use the same parser. The separate REPL flag applies only to the submitted async wrapper. Its top-level slots use native variable references in that cell's lexical environment. The internal `_MAR_CellBindings` export borrows a private null-prototype record of reassigned bindings and returns an owned snapshot including initialized declarations, not a handle to the environment. The internal `_MAR_ProxyCheck` returns an owned predicate for rejecting nested proxies before automatic serialization can invoke traps. Private captures cannot be restored from source. Compile-only checks, setup and function restoration do not enable this flag. `_MAR_ParseJSON` borrows NUL-terminated UTF-8 and returns an owned FFI value, including exceptions. `_MAR_CellJobs` selects one Context for pending jobs, or drops that Context’s queued jobs before disposal. The Node loader uses synchronous WASM initialization and a static `createRequire` import so history projection needs no async boundary. The `@jitl` archive supplies the JS FFI table, not the old WASM. `runtime/index.mjs` and `runtime/NOTICE` are maintained inputs; the other three runtime files are generated.

## Reproduce from the SDK directory

Use Linux x86_64 with Bash, curl, GNU coreutils, sed, tar, gzip, xz, GNU diffutils, patch, GNU Make, Python 3, Node.js and a JRE for Closure. The reference build used Node 24.15.0, GNU Make 4.4.1, Python 3.14.4 and OpenJDK 8. Use a temporary path without spaces.

```sh
pnpm quickjs:rebuild
# Offline: provide a directory containing the four archives named in the lock.
bash vendor/quickjs/rebuild.sh /path/to/archives
```

The first command downloads about 347 MB. Both modes verify all archives before extraction, compile in a fresh temporary directory, verify the digests and compare the results byte for byte with `runtime/`. Temporary files are removed on exit. To recover generated files instead of comparing with the checkout, set `QUICKJS_OUTPUT_DIR` to a **new** directory under an existing parent. The script only exports verified bytes and never replaces existing files.

## Upgrade the engine

Run from `mar-agent/` in a clean checkout. Keep the old bundle for comparison. Pin a reviewed full `bellard/quickjs` commit, never a moving branch. An engine update does not require changing `quickjs-emscripten-core`, the bindings or Emscripten.

1. Compare the old and proposed commits. Check `quickjs.h` for changes to `JSValue`, evaluation flags and the C API used by the FFI. Check the WASM32 build, not just native QuickJS. In particular, cell and trace flags use bits 8 and 9. Add a behavioral regression for the fix motivating the upgrade and run it against the old engine first.
2. Download the commit archive using the URL pattern in `quickjs.lock.json`. Verify the source revision and review the archive before recording its SHA-256. Update `sources["quickjs.tar.gz"]`, the local version (`<core>-qjs.<short SHA>.1` for a new pin), `runtime/NOTICE` and the revision above. Preserve applicable notices. Increment the final number for subsequent local runtime changes.
3. Extract the new source in a scratch directory. Save pristine `quickjs.c`, apply `atomics.patch` first, save that intermediate file, then apply `cell.patch`. Use `patch -p1 --fuzz=0 --batch` in the source directory. Review offsets and rejected hunks against the new code. Check whether upstream now guards Atomics teardown, and review parser initialization, lookahead, cleanup and the MAR exports. Do not transplant old upstream functions wholesale.
4. Regenerate each patch against its own input using `diff -u --label a/quickjs.c --label b/quickjs.c BEFORE AFTER` (exit 1 means differences). Record the SHA-256 of the two patch files as `patchSha256` and `cellPatchSha256`, respectively. Keep the build recipe and lock in sync if a patch is retired.
5. Run the rebuild in a fresh directory as shown below. On a changed runtime the first run prints candidate hashes before failing the old runtime digest check. Only proceed if compilation succeeded and the failure is the expected digest mismatch. Review the printed hashes and update only the affected entries under `runtime` in the lock. Never bypass archive, patch or ABI checks. Rebuild to a new output path and inspect the verified files before replacing anything.

```sh
# Bash. Use the same four pinned archives for each build.
archives=/absolute/path/to/archives
mkdir -p ../test/runs
work=$(mktemp -d ../test/runs/quickjs-upgrade.XXXXXX)
bash vendor/quickjs/rebuild.sh "$archives"
```

After updating the digests, export and compare in the same Bash session. `diff` exits with 1 for differences; any higher status indicates an error. Check the loader, bindings and notices, and compare the WASM imports and exports if the binary changed.

```sh
QUICKJS_OUTPUT_DIR="$work/candidate" bash vendor/quickjs/rebuild.sh "$archives" &&
  diff -qr vendor/quickjs/runtime "$work/candidate"
```

Only after accepting the differences, install all three generated files together:

```sh
cp "$work/candidate/"{emscripten-module.mjs,emscripten-module.wasm,ffi.mjs} vendor/quickjs/runtime/
```

## Verify an upgrade

```sh
bash vendor/quickjs/rebuild.sh "$archives"
pnpm build
pnpm exec vitest run --config vitest.config.ts test/unit/{code-mode*,code-exec-cells,execution-code-mode,session-code-mode-analysis,context-gc,context-gc-replacements,context-gc-observations}.test.ts
npm pack --dry-run --ignore-scripts
```

Require byte-for-byte reproduction. Only `runtime/` should appear under `vendor/` in the package. Keep the engine, loader, FFI, entry point and third-party notices together. Do not publish a separate variant or substitute the upstream prebuilt engine.

Check that `for await` waits for cleanup on early exit, while array and argument spread do not call `return()` when `next()` throws. Check that the scanner and worker agree on mixed Heredoc delimiters and source ranges. Exercise streaming, worker isolation, execution interrupts and memory limits. If verification fails, keep the previous lock, patches, notices and runtime together until the discrepancy is resolved.

## Report performance on every upgrade

Include a before/after comparison even for bug-fix upgrades. Use the same machine, Node version, SDK, limits and inputs for both bundles. Run these eight cases with a mock tool that returns `{ data }` and a no-op observation sink:

- Run a minimal cell (`1;`) without calling the tool.
- Run 100 sequential `observe.result(await tools.echo({}))` calls in one cell with `data: true`.
- For each of three payloads, run one cell that discards `await tools.echo({})` and one that passes the original result to `observe.result`. Use 128 KiB of ASCII `a`, an array of 4,000 objects with zero-based `id` and `val: "abcdefghijkl"`, and 1 MB of UTF-8 text (two Chinese characters followed by a four-byte emoji, repeated 100,000 times). Prepare the payloads outside the timer.

Run five paired rounds, alternating which bundle goes first. Start a fresh Node process for each bundle in each round. For each case discard four warmups, then time 15 iterations. Create a fresh engine before each timer starts; measure from just before `execute` through completion of `dispose`. Report the median of the five round medians. Stop and investigate failed iterations rather than counting them as fast runs.

Identify both runtime pins, the environment, limits and any deviations from this procedure. For each case report old and new latency in milliseconds and `100 × (new − old) / old` (negative is faster). Repeat apparent regressions and flag inconsistent results. State what improved, what slowed down and what remains uncertain. Do not extrapolate microbenchmarks to end-to-end Agent speed. If a comparison is unavailable, explain why instead of claiming a speedup.
