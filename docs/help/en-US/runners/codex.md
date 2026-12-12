---
title: Install, Configure, and Use Codex
lastUpdated: 2026-12-12
---

# Install, Configure, and Use Codex

Install and sign in to Codex as the account that actually runs Node. Other accounts' sign-in state is not shared automatically.

## Installation

Run as the account that actually runs Node:

```bash
npm install -g @openai/codex
codex --version
```

Run `codex` under the same account and follow its prompts to sign in with ChatGPT or configure a supported authentication method. See the [official Codex CLI documentation](https://developers.openai.com/codex/cli) for installation and sign-in options. If Node uses a different `HOME`, it cannot use another account's sign-in state.

## Procedure

1. Restart Node and wait for **Supported Agents** in Node details to include Codex.
2. Open a Workspace, create a session, and choose Codex and the model, reasoning level, and permission mode offered by the UI.
3. Send a message. Use Compact if it is available in the session.

**Success:** the session shows Codex responses, tool activity, or file changes and remains available to reopen and continue after refresh.

## Troubleshooting

- **Codex is missing from Node details:** run `codex --version` as the Node service account; check its sign-in state, `HOME`, `PATH`, and Node logs.
- **Usage is unavailable:** account usage appears only when the current Codex sign-in method supports queries. This does not prevent conversation.
- **An existing Codex session cannot continue:** the first message validates the continuation path. If it errors, check service-account sign-in and the Workspace path, then inspect local Codex state. Before retrying, verify whether the action already completed to avoid repeating side effects.

Next: [Agent Troubleshooting](runner-troubleshooting.md).
