---
title: Choose an Agent
lastUpdated: 2026-12-12
---

# Choose an Agent

When creating a session, choose an Agent that fits the project's toolchain and account setup. Node details list only Agents that are installed, runnable, and configured on that Node. The UI shows only currently available models, reasoning levels, and permission modes.

- **MAR Agent:** requires an enabled model, model-use authorization, and a bound credential whose scope includes you. Model management does not automatically grant model use or access to credential details. See [Configure and Use MAR Agent](mar-agent.md).
- **Codex:** uses the Codex CLI account signed in as the Node service account.
- **Claude Code:** uses the Claude Code sign-in or provider configuration available to the Node service account.
- **OpenCode:** uses providers and models declared in the Node service account's global configuration.

New sessions choose the first available Agent in this order: **MAR Agent, Codex, Claude Code, OpenCode**. Existing sessions remain with the Agent that created them; selecting another Agent does not convert their history. To switch, create a new session. After sending a message, confirm that the session shows the selected Agent's reply or tool activity. For setup steps, open the corresponding page above; if an Agent or model is missing, see [Agent or Model Unavailable](runner-troubleshooting.md).
