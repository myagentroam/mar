---
title: Extension runtime API
lastUpdated: 2026-12-24
---

# Extension runtime API

The default export of a [JavaScript extension](extension.md) receives the following context. Use IDs only for visible targets; missing targets are null.

```ts
interface Context {
  appId: string;
  snapshotId: string;
  accountScope: string;
  preview: boolean;
  signal: AbortSignal;
  workbench: {
    getState(): Readonly<State>;
    subscribe(
      listener: (state: Readonly<State>) => void,
      options?: { signal?: AbortSignal }
    ): () => void;
  };
}
interface State {
  page: string;
  mode: string;
  mobile: boolean;
  theme: 'dark' | 'daylight';
  locale: string;
  running: boolean;
}
```

Render `getState()` before subscribing. The returned function unsubscribes; exit also unsubscribes. Scope local data by `accountScope` and `appId`. Keep preview positions separate. When reading `GET /api/experimental/apps/{appId}/settings`, use `items` only if the response `snapshotId` matches. Never export credentials.

## Same-origin requests

These examples use the signed-in account on version 0.19.3. They are not a permission list. Experimental routes can change. Stop on a sign-in or access error; never forward cookies or tokens. Use the activation signal to cancel pending reads.

| Method and path                                 | Input and result                                                                                                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/experimental/apps`                    | `items` lists accessible apps and their current releases. Visibility is not consent to run an extension.                                                                                        |
| `GET /api/experimental/apps/{appId}/settings`   | Returns `items`, `revision` and `snapshotId`. Use non-secret values only.                                                                                                                       |
| `PATCH /api/experimental/apps/{appId}/settings` | Send JSON with the reviewed `snapshotId`, `revision` and `changes` map. Writes require a valid same-origin session and anti-forgery header. On conflict, read again and ask before overwriting. |
| `GET /api/me/usage/overview`                    | Pass `from` and `to` in milliseconds and `timeZone`. Read `totalTokens`, `inputTokens` and `cacheReadTokens` for each period. Missing usage is not zero.                                        |

```js
const to = Date.now();
const query = new URLSearchParams({
  from: String(to - 86400000),
  to: String(to),
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
});
const response = await fetch('/api/me/usage/overview?' + query, { signal });
if (!response.ok) throw new Error('Usage unavailable');
const { last24Hours, last7Days } = await response.json();
```

## Notification previews

Listen on `window` for `mar:notification-preview`. Display the title (`detail.title`) and message (`detail.message`) as plain text. If there is no message, show only the title. Call `detail.open()` on click. Call `preventDefault()` only after displaying the replacement. Remove it when `detail.signal` or the extension signal aborts. Otherwise leave the original preview intact.
