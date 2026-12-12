---
title: Install, Configure, and Use Claude Code
lastUpdated: 2026-12-12
---

# Install, Configure, and Use Claude Code

Install and authenticate Claude Code as the account that actually runs Node. MyAgentRoam does not copy, convert, or host Claude Code account configuration.

## Installation

Run `claude --version` first under the actual Node service account. MyAgentRoam currently supports only `2.1.x`. Do not overwrite a version already in use without checking with the administrator. For a new installation or an approved update, run this as the Node service account, without `sudo npm install -g`:

```bash
npm install -g @anthropic-ai/claude-code@2.1
claude --version
claude doctor
```

Run `claude` under the same account to sign in to Anthropic or configure a supported provider using the [official setup guide](https://code.claude.com/docs/en/setup). On Windows, WSL or Git for Windows may be used; verify platform requirements in the guide.

When changing the Node service account, migrate only the required Claude Code configuration and authentication, and restrict access to that account. Do not copy history, caches, project sessions, or another account's entire home directory. Run `claude --version` with the service's actual `HOME` and `PATH`, restart Node, and confirm Claude Code appears in Node details.

## Optional configuration

To override the displayed context window, set `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS` to a positive integer in the Node service environment. Without an override, the default is 200000 tokens; the same variable can also be read from the account's Claude configuration.

## Procedure

1. Restart Node and confirm **Supported Agents** includes Claude Code.
2. Create a session and choose a model, reasoning level, and permission mode offered by the UI.
3. Enter `/plan` to plan. Review the plan, then close planning or select **Implement** to make changes.

**Success:** the session returns content; context usage updates when Claude Code provides it, and the plan card offers a way to continue with implementation.

## Troubleshooting

- Agent unavailable: check the version, authentication, HOME/PATH, and network under the service account.
- Unexpected context total: set `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS` correctly and restart Node.
- Missing external history details: confirm that the history belongs to the actual Node service account, then refresh the session.

Next: [Agent Troubleshooting](runner-troubleshooting.md).
