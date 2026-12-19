# Streaming UI

Private React client runtime for **trusted** TSX. A host supplies a dedicated empty element and a synchronous module resolver. This is not a sandbox: author code runs in the page, can perform side effects on open revisions and can block the main thread. The document must permit `blob:` scripts. No eval permission, remote module service or global component registry is required.

```ts
import { createSession } from '@myagentroam/streaming-ui';

const session = createSession(container, {
  maxLength: 48_000,
  resolve: loadBundledModule,
  onCommit: (final) => checkForVisibleContent(final),
  onFailure: () => restoreSource()
});
session.update(openSource, false);
session.update(completeSource, true);
session.dispose();
```

Pass cumulative snapshots, not deltas. Use one session per logical stream and dispose it on replacement, including a retry with identical text. A final revision is terminal. React must be shared with the host resolver, including `react/jsx-runtime`. The host owns the module allowlist, visibility, source fallback, final deadline, form handling and style scope. It must dispose even on failure. A commit can have no visible content. A default component takes precedence over an element supplied to `render`.

The `./prefix` entry exports `openCandidate` (one-shot) and `createPrefixReader` (per-stream). Neither imports React or executes code. A candidate is a source cut for strict parsing, not an assertion of syntax or safe behavior. Closed input never uses that cut. The compiler optimizes strictly parsed data and intrinsic JSX trees. For large trees it can retain plain string attributes and read identifiers through closures in their original scope. Components, spreads and more complex expressions stay on the Babel path. Compatible direct JSX returns reuse the actual React type through a revision context. Unknown initializers, changed captured bindings, or unsupported component shapes can remount. The runtime does not copy Hook state or guarantee rollback of author side effects.

## Verification

From the workspace root:

```sh
pnpm --filter @myagentroam/streaming-ui typecheck
pnpm --filter @myagentroam/streaming-ui test:unit
pnpm test:e2e --fixtures test/e2e/content-preview-packages.spec.ts test/e2e/conversation-markdown.spec.ts --grep 'React|fence preview'
```

The production host owns the replay harness. With the pinned Chromium installed, the following captures a standalone runtime and measures it offline. Use only an approved local reference artifact with the same `mountPreview` contract. Omit the last argument for a single-build probe.

```sh
MAR_TEST_RUN_ID=local-trial node packages/markdown-preview/scripts/replay.mjs
for n in 1 2 3; do
  MAR_TEST_RUN_ID="compare-$n" REPLAYS=67 SCENARIO='^nodes-20000-1$' \
    node packages/markdown-preview/scripts/replay.mjs /path/to/reference-runtime.js
done
node packages/markdown-preview/scripts/replay-report.mjs test/runs/compare-*/nodes-20000-1.json
```

Use a fresh ID for each independent batch. Resume an interrupted batch only with the same inputs and no concurrent writer. Cases use UTF-16 lengths and one, four or twelve previews. `nodes` streams dense JSX, `data` ends with a data-dependent view, and `history` mounts closed snapshots. The paired report uses renderer thread CPU, long-task excess, sampled JS heap, frame intervals, key dispatch acknowledgement and first/mid/final layout observations, not a measurement of physical display time. The report is per scenario, not a substitute for correctness, accessibility or release checks. Rerun the independent React DOM comparisons, lifecycle tests and paired probes after changing React, Babel, the compiler fast paths or host bundling.
