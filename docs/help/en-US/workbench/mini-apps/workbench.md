---
title: Authorize workbench debugging
lastUpdated: 2026-12-24
---

# Authorize workbench debugging

Only authorize an Agent you trust. It can read this tab, execute JavaScript, operate controls and run unpublished code. This can change or transmit real data as you. Open the session you want to authorize. In **Settings → Developer**, check the session title. **Work** also shows the workspace; **Chat** identifies the selected chat. Select **Allow Agent to debug this workbench** beside the intended session and confirm. Send a new message in that session to start debugging.

```sh
mar-workbench --help
mar-workbench describe
mar-workbench snapshot
mar-workbench inspect --selector 'main' --styles color,background-color
mar-workbench extension preview APP_ID --snapshot SNAPSHOT_ID
mar-workbench describe
mar-workbench extension stop APP_ID --instance INSTANCE_ID
```

Run these inside the Agent environment. Replace uppercase placeholders with the app and snapshot IDs from upload and the instance ID returned by preview. In Chat use `marapp` to upload; in Work use an existing draft you can manage. Upload a changed snapshot and preview it without publishing. After a timeout check `describe` before retrying; refresh stale references with `snapshot`. Card previews and debugging stop separately. **Stop debugging** or reload to revoke access. Actions already taken remain in effect.

`evaluate` reads an async function body from stdin. `console` and `network` cover only some events during debugging. `screenshot -o check.png` requires the user to select this tab and a new file in the workspace. Use `inspect` if capture is unavailable.
