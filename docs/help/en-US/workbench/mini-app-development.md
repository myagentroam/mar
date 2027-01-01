---
title: Develop a MAR Mini App
lastUpdated: 2027-01-01
---

# Develop a MAR Mini App

Choose `app` for a standalone page, `widget` for a panel, and [extension](mini-apps/extension.md) for trusted workbench code. Declare one, two or all three in `app.json`. Only `app` supports sharing and installation. A package declaring only `widget` has no full page. Legacy HTML packages without these declarations still open as pages. See [themes](mini-apps/theme.md), [debugging](mini-apps/workbench.md) and [runtime API](mini-apps/api.md).

Set a semantic version at the top level of `app.json`, for example `"version": "1.2.0"`. All entries share it. Change it when you release new code so users can distinguish updates. Older packages without a version still work. The version is independent of `apiRevision`.

## Start with HTML {#start}

For editor completion, download `/mini-app-sdk.d.ts` from this site and include it in your project. Do not load the declaration file as a script.

Put `index.html` at the ZIP root and use relative paths. No build or external SDK is required. The page runs in an isolated frame. Do not rely on account cookies, the parent DOM, or direct browser storage. [Import and preview](mini-apps.md) only trusted code: previews can modify real records and call the linked chat.

The platform injects `mar.app` into every entry page. Plain HTML works without calling the SDK or using Vue or MAR UI. You can omit `apiRevision` from `app.json`: the platform records the current API revision for new apps and preserves it on edits. Remove any `"apiRevision": null` before importing a ZIP.

Add `app.json` beside the entry file to declare metadata, settings, and an optional widget. Include every referenced file. Use an SVG or PNG for the optional `icon`. Use a square image with sharp corners for best results. The workbench rounds the corners to fit each placement. To share a single entry, set the widget entry to `index.html` and check `(await mar.app.context.get()).surface` for `widget` or `standalone`.

Import ignores unrecognized fields in `app.json` and omits them from the exported ZIP. Keep the original package if you need those fields. Invalid values for supported fields still prevent import.

For bilingual apps, put the English `name`, `shortName`, and `description` at the top level and translations in `locales`. The workbench uses its current language. Each missing field falls back to `en-US`, then the top-level value.

```json
{
  "name": "Brief",
  "locales": { "zh-CN": { "name": "简报" } },
  "app": { "entry": "index.html" },
  "widget": { "entry": "index.html", "width": 464, "height": 320 },
  "settings": {
    "region": {
      "type": "select",
      "label": "Region",
      "options": ["north", "south"],
      "default": "north",
      "optionLabels": { "north": "North", "south": "South" },
      "locales": {
        "zh-CN": { "label": "地区", "optionLabels": { "north": "北方", "south": "南方" } }
      }
    }
  }
}
```

Translate `label` and `description` in each setting’s own `locales`. For `select`, map values from `options` to display names in `optionLabels`. Each missing translation falls back to `en-US`, then the field’s own text. An unlabeled option shows its value. Import fails if two options in the same field have the same display name after fallback in either language. Keep `options` and `default` independent of language: choosing **北方** or **North** stores `north`.

## Interface and colors {#ui}

- **Widget:** Prefer standard MAR UI controls and the workbench theme by default.
- **Standalone:** Prioritize the user's intent. Use standard MAR UI controls when they fit.

Before using MAR UI controls, read the [catalog and relevant examples](mini-apps/ui.md). See the [theme reference](mini-apps/ui.md#theme) for theme variables and custom palettes.

## Records and local drafts {#store}

Keep each independently edited record under its own key. Read before writing, including when the key is absent. Use the revision from that read. On conflict, read again and reconcile; do not blindly replace someone else’s changes. After a lost response, check the saved value before retrying.

```js
const { store, local } = mar.app;
const current = await store.get('reports/1');
if (!current.exists) {
  await store.set('reports/1', { title: 'Brief' }, { ifRevision: current.revision });
}
const page = await store.list('reports/', { limit: 20, includeValues: true });
```

Continue with `cursor: page.nextCursor` and the same options until the cursor is null. `store.watch('reports/', refresh)` returns an unsubscribe function. Reread on `resync`. Keep edits in `local.set('draft/editor', value)` on each input. Restore with `local.get` in the same tab. Delete only the draft matching a confirmed save. Device storage is not synchronization. If storage fails, keep the page open and copy unsaved text.

For large lists, pass `fields: ['title']` on a `set` operation in `store.batch` and request `store.list('reports/', { projection: true })`. Each summary is limited to 2 KiB. Writing without `fields` clears it. Read missing summaries or full records with `store.getMany(keys)` (up to 100 keys). If `remaining` is positive, request the unreturned tail of the array.

`store.batch` accepts up to 50 distinct keys per request (1 MiB total). Each operation needs `op` (`check`, `set`, `delete`, or `expire` as described below), `key`, and `ifRevision`. A `set` also needs `value`. If any revision conflicts, nothing is written. Reread before retrying. Only set `ttlSeconds` for disposable data: the value becomes unavailable at expiry. Omitting it on a later write removes the deadline.

Use `store.usage()` for quotas and the current revision. To catch up from a saved revision, call `store.changes({ since })`. Pass the returned `revision` as `since` and keep `until` fixed until the two match. Pass `projection: true` for summaries. Reread changed keys if the summary is missing or you need the full value. If `reset` is true, reload the list instead.

### Query sorted records {#collections}

For HTML entries, check that `mar.app.context.get()` resolves to `apiRevision: 1` and `storeRevision >= 2`. If unavailable, upgrade the workbench and server before writing a new format. Only the current published entry or extension can define indexes. Previews and shared pages can query ready indexes, not change them. Use the extension's injected `store` in place of `mar.app.store`.

```js
const reports = mar.app.store.collection('reports');
const spec = {
  prefix: 'reports/',
  version: 1,
  fields: { team: 'string', rank: 'integer' },
  summary: ['title'],
  indexes: { byRank: ['team', 'rank'] }
};
const result = await reports.define(spec);
if (result.ready) {
  const page = await reports.query({
    index: 'byRank',
    equals: ['A'],
    range: { gte: 0, lt: 10 },
    limit: 50
  });
}
```

If `ready` is false, repeat the same definition to continue. Prefixes must not overlap. Increase `version` for changes. Each record must be an object. Index top-level strings, booleans or safe integers. Missing fields sort before null, then values; strings use UTF-8 byte order. Use up to eight indexes of four fields each. Keep the summary under 2 KiB. Supply equality values in index order, then an optional range on the next field. Pass `nextCursor` as `cursor` without changing the query. Restart on `APP_CURSOR_INVALID`. Read the full value with `get`.

Before enabling `protectedWrites: true`, back up your data and update all writers. Each mutation under the prefix must use `batch` with `collectionVersion` matching the definition. Older pages and single-key commands will receive `APP_FORMAT_REQUIRED`. If a collection declares `retentionSeconds`, an `expire` operation with matching `ttlSeconds` starts retention without changing the JSON. It becomes unreadable at expiry. Check `expiresAt` in milliseconds before restoring with a conditional `set` without a TTL.

## Settings and Agent requests {#chat}

To send requests to a chat or read receipts, add `"chat": true` at the top level of `app.json` and link a chat in **Settings**. This also applies to existing apps: update and publish a new version before using chat. Omitting the field or setting it to `false` disables chat access.

Read `await mar.app.config.get('region')`. Declare secret fields with `type: 'secret'` but never include their values in code, the ZIP, URLs, or logs. Share recipients can read any key the app can read. Chat requests may cost money or trigger external actions. Require a deliberate user action before sending.

Create a unique `requestId` with `crypto.randomUUID()` and keep it until the outcome is known. Subscribe with `mar.app.agent.subscribe(receive)` before calling `mar.app.agent.send({requestId, text, callback:true})`. Match receipts by ID. Acceptance is not completion. Call `mar.app.agent.get(requestId)` after reconnecting, on `resync`, or if a response is lost. The SDK briefly retries missing receipts and interrupted reads. If still uncertain, keep the same ID and query again later. Do not resend the task to recover a receipt. Stop listening when the task finishes or the page closes.

## Build a widget {#widget}

Add `widget` to `app.json`. Width and height are preferred pixels, not a guaranteed viewport. Include a separate `widget.html` or reuse the main entry:

```json
{
  "app": { "entry": "index.html" },
  "widget": { "entry": "index.html", "width": 464, "height": 320 }
}
```

In a module script, use the actual surface, not screen width, to choose content.

```js
const { surface } = await mar.app.context.get();
document.body.dataset.surface = surface;
```

Keep focus and input when the widget is resized. Share [record keys and revisions](#store) across surfaces; do not rely on page memory surviving a switch. Preview both surfaces and check narrow widths, keyboard access, empty states and [colors](mini-apps/ui.md#theme).
