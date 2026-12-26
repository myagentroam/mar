---
title: Install, Configure, and Use OpenCode
lastUpdated: 2026-12-26
---

# Install, Configure, and Use OpenCode

Install OpenCode and declare its providers and models in the Node service account's global configuration. Workspace-only models, automatic discovery through OpenCode Gateway, and conversion from Claude Code configuration are not supported.

Before installing, run `opencode --version` under the actual Node service account. MyAgentRoam currently supports only `2.x`. Do not overwrite a version already in use without checking with the administrator. For a new installation or an approved update, run:

```bash
npm install -g @opencode/cli@2
opencode --version
```

On Windows, run `opencode --version` from that account's PowerShell. See the [OpenCode documentation](https://opencode.ai/docs/) for other platforms. Remote installers run with the current account's privileges; inspect their source before running them instead of piping an unreviewed script into a shell.

When changing Node accounts, migrate only required global configuration and credential files (usually under `~/.config/opencode/`), and restrict access to the new service account. Do not copy logs, session databases, or caches from `~/.local/share/opencode/`. Verify `opencode --version` with the service's actual `HOME` and `PATH`, restart Node, and confirm OpenCode appears in Node details.

After Node reports OpenCode, create a session and select the model name shown by the UI. Provider prefixes may be hidden from display. Select only an offered reasoning level. `/plan` sends subsequent messages to OpenCode's native Plan Agent; **Implement** returns to the build Agent.

Provider credentials may come from the service account configuration or authorized MyAgentRoam environment secrets. If image input is required, confirm that the selected OpenCode model is configured with image capability.

In `~/.config/opencode/opencode.json` or `opencode.jsonc`, the following configuration illustrates a custom provider using the OpenAI-compatible **Chat Completions** API and a model with image input. Replace the example endpoint and model, configure the environment secret separately, and declare image capability only if the service supports it. Check the fields and adapter against the [OpenCode provider documentation](https://opencode.ai/docs/providers/) for your installed version; for a Responses API, use `@ai-sdk/openai` as described there rather than copying this Chat Completions configuration.

```jsonc
{
  "providers": {
    "mar": {
      "package": "@ai-sdk/openai-compatible",
      "env": ["MAR_PROVIDER_API_KEY"],
      "settings": {
        "baseURL": "https://api.example.com/v1",
        "apiKey": "{env:MAR_PROVIDER_API_KEY}"
      },
      "models": {
        "your-model": {
          "capabilities": { "input": ["text", "image"], "output": ["text"] }
        }
      }
    }
  }
}
```

For image attachments, explicitly configure `capabilities.input` containing `image` for a model that actually supports images. Restart the OpenCode service instance after changing its global configuration. A native `opencode run --model <provider/model> --file <image-path> <prompt>` can test the attachment path, but it makes a real model request; use an authorized test image and provider. Reading an image with a tool alone does not prove attachment support.

If no models appear, confirm the Node service account has listed them in its global configuration and can access the required credentials. The selector displays the configured `name` or, if absent, the model ID. Send a test message and reopen the session after refreshing to verify the setup.

For `SESSION_INVALID`, refresh the session and select a model that is still available. If the problem persists, create a new OpenCode session.

For a failed request, first check the selected model, credentials, network access, and Node logs. Reproduce with the same command, Workspace, and service account. If the request may have changed files, verify whether the change already happened before retrying.

For standalone image inputs without a reusable Workspace file reference, MyAgentRoam temporarily retains a copy in `temp-files/` under the Node's private data directory. Existing Composer attachments reuse their file without another copy. If OpenCode trims older media and the model receives `[Media removed]`, the Agent can use `read` on the retained copy without asking you to save the image again.
