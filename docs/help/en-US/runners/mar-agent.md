---
title: Configure and Use MAR Agent
lastUpdated: 2026-12-12
---

# Configure and Use MAR Agent

MAR Agent is built into Node and does not require an external Agent CLI. Every user can add and manage personal models under **Admin → MAR Agent Models**; authorized administrators manage and grant organization models. Users who satisfy both model access and the bound credential scope can select **MAR Agent** for a new session.

See [Upgrade MyAgentRoam](../deployment/upgrade.md) for coordinated version changes and older Node upgrade restrictions.

## Configure models

API-key models using OpenAI Responses or Anthropic Messages can configure an independent **SOCKS5 proxy** using `socks5://[username:password@]host:port`. URL-encode special characters in credentials. Editing fetches the saved proxy on demand; leaving it unchanged preserves it, clearing and saving selects a direct connection, and duplicated models inherit an editable copy. The execution Node connects to the proxy: `localhost` means that Node, not your browser or Server. Proxy failures never fall back to a direct connection. This setting applies to Responses HTTP/1.1, HTTP/2 and WebSocket, and to Anthropic requests. The Node must advertise model SOCKS5 support; upgrade it otherwise. Subscription models always use their OAuth credential’s proxy, without a model-level override. The complete URL is fetched only for authorized editing and never enters model lists, logs or session records; do not share screenshots containing proxy passwords. Auxiliary tasks use the proxy of their selected model. Tools such as Web Fetch do not inherit model proxies.

Choose **Off** or **Automatic** in the model’s **Context GC** field. The default is Off. Off disables routine reclamation but not automatic Compact or image reclamation at the hard limit. In Automatic mode, the next request after a successful `thought` or a normally completed turn can check for eligible reclamation. After upgrading, the former GC with thought setting becomes Automatic. Existing Automatic and Off settings are retained. Both settings require a Node that supports per-model Context GC controls. Changes apply to subsequent executions.

Regardless of the Context GC setting, MAR Agent can use `thought` when a conclusion is worth reusing. The Workbench shows only a short title in your language in Reasoning, not the detailed note or a tool call. Compact does not require a Thought.

**Use resource URLs** requires both the global setting and the model option: the global setting defaults on and each model defaults off. Changes apply to the next execution. This currently applies to images. When enabled, images use fixed signed URLs valid for 24 hours without renewal and are not subject to image-watermark GC. Otherwise, recent attachments and tool images stay visible across requests in a bounded inline window. In Automatic mode, inline images and text share GC checkpoints. During a GC check, historical encoded image payload above 7 MiB can be reclaimed oldest first down to at most 5 MiB, protecting the latest two successful model rollouts. Text GC can also reclaim mature images above 5 MiB. A request can contain at most 15 MiB of encoded inline image payload. Both Off and Automatic can reclaim protected historical images to meet this limit without discarding fresh images. A request that still exceeds the limit is not sent. Eviction does not delete attachment or image files. Image attachments remain files with usable paths; the model can reopen an image by attachment path or a `resourceId` owned by the current session. Release notices retain the corresponding resource ID. The tool always reports image dimensions and returns at most 3 MiB per image. Larger images can be explicitly resized with `resize` or inspected locally with `region`; transformation source files can be up to 20 MiB. The image budget excludes text and tool definitions, so it is not a limit on the whole request body. Both modes share independent resource storage, and disabling URLs does not disable vision. Older image-history formats are no longer restored as visual input; their text and attachment files remain. The Node must advertise resource-input support.

Each model is an independent connection. The form offers **Codex**, **ChatGPT plan authorization**, **X subscription OAuth (experimental)**, **OpenAI Responses**, and **Anthropic Messages** as connection types. For Codex, select an existing Codex credential. Enter or edit the model ID directly: there is no catalog picker, and the ID need not appear in the credential's live model catalog. Changing credentials preserves the entered model ID; the display name remains editable. The live catalog is loaded only when you explicitly choose **Load model catalog** for bulk import. Codex uses its fixed service endpoint. OpenAI Responses and Anthropic Messages use an explicit Base URL and inline API key. A new model starts with `256000` context tokens and `32000` maximum output tokens; switching connection types preserves compatible fields, including the model ID, token limits, capabilities, reasoning efforts, and model purposes. Switching between OpenAI Responses and Anthropic Messages keeps the inline API key and custom Base URL; only default addresses change with the protocol. A temporary switch to OAuth and back also preserves the entered key and custom address. OAuth uses fixed endpoints, and an incompatible OAuth type requires selecting another credential. Editing retains saved values; existing keys are not returned to the browser, and leaving the key blank keeps the saved key. Catalog imports preserve limits explicitly supplied upstream. A missing context limit is prefilled with `256000` and can be edited before import; a missing maximum output limit defaults to `32000` (reduced to stay strictly below smaller context windows). Image input, session title generation, Code Mode, Hosted Web Search, Responses continuation, selectable reasoning efforts, and the default reasoning effort are maintained on the model form; transport selection is available for every Responses connection type. When a regular Workspace session or hosted conversation needs a generated title, MAR Agent uses the first enabled available model with **Session title generation** selected, following model order; if none is selected, it falls back to the conversation's current model. The default reasoning effort is always required. Even when no reasoning choices are exposed to users, MAR Agent uses that default internally. For Grok models without configured reasoning choices, unsupported reasoning parameters are omitted on the wire.

Select **Duplicate** in a manageable model’s actions to open a prefilled creation form with a copy suffix in its default name. You can change configuration, credentials, and ownership before selecting **Save**; cancelling creates nothing. Unless replaced, the inline key or compatible OAuth reference is reused securely by the Server without returning secrets to the browser. The new model has an independent configuration ID and is appended to the list; access grants and test results are not copied. Duplication requires management permission on the source, and the new ownership and credential scope are checked again when saving.

Responses models, including inline API keys, can select WebSocket, HTTP/2, or HTTP/1.1 (X subscription supports WebSocket and HTTP/1.1). A failed selected transport does not silently switch protocols. HTTP and WebSocket both allow server-side continuation; switching transport preserves the checkbox. Only HTTP requests with continuation enabled send `store:true`. HTTP with continuation disabled and all WebSocket requests send `store:false`; there is no separate storage setting. With HTTP continuation enabled, the initial request and full-history replays after an invalid reference also ask the upstream to retain responses; consult its retention policy. Enable continuation only when the upstream supports it. A missing or expired response reference triggers one full-history replay within the request attempt budget, provided no semantic output has been committed; authentication, rate limits and unrelated errors are not treated as expired references. Adapter restarts and changed core prompts also replay full history. HTTP continuation requires a Node advertising the corresponding capability. Anthropic Messages prompt caching is managed automatically without this setting.

New model creation and OAuth catalog import both offer **Personal / Organization** ownership to enterprise administrators. Ownership is independent of credential scope: choosing an enterprise credential does not automatically share the model. Create an organization-owned model and then use its authorization action to share it with users, organizations, or the enterprise. Personal models have no authorization action. Editing an existing model shows its ownership without changing it; recreate or import it with organization ownership when sharing is needed. The model list shows the complete manageable set without pagination. Editing, testing, refreshing, and deleting reload the complete current result.

MAR Agent does not impose a cumulative token budget or model-round limit on a run, or force finalization based on cumulative usage. Long tasks can continue after Context GC or Compact; context-window checks, cancellation and model-request timeouts still apply. Provider plan, account and request limits are unaffected.

The Workspace session segment heading and its [Info details](../workbench/conversation.md) show the latest available Latency and average output TPS. Latency updates after the first valid semantic model response. TPS is an end-to-end estimate: the provider's final output token count divided by the elapsed time from starting the model request to receiving its completion. Positive durations under one second are counted as one second. The token count can include hidden reasoning and tool-call arguments. The elapsed time includes the wait for the first response, network time, and hosted tools run within the request, but excludes client tools run outside it. This is not the model's raw generation speed. If final usage or valid timing is missing, or the request is cancelled, no new TPS is published and the previous valid value stays within the same Run.

Every user can use the **My model order** tab to arrange their authorized models in the model picker. This does not affect other users, the administrator-defined default order, session title generation, or template candidates. Newly available models that the user has not arranged remain after the saved personal order in the administrator-defined default order. System administrators manage that global default in the **Models** tab, which lists a model’s name, connection type, model ID, availability, access, and test status. The list omits credentials and Responses transport; Codex transport remains available in the model editor. Removing a model does not require disabling it first and is not blocked because the model is currently in use. A model request that has already started may finish naturally, while later attempts to use the removed model fail because it no longer exists. Model capability columns are for display only. Select **Adjust order**, drag the handle at the start of each row, then select **Save order** to persist the complete order and leave sorting mode. **Cancel** restores the order from before editing.

After saving, select **Test** and choose an online Node whose version, runtime-credential capability, and transport support match the model. The Node performs a real minimal request without creating a Workspace Session or Run. The test dialog stays open after success or failure and shows the result, code, HTTP status, message, Server request ID, and—when the Node provides upstream details—the upstream request ID, content type, `Retry-After`, and response body as selectable plain text. The bounded body may include a truncation notice; HTML is never rendered. Starting another test or changing the model or Node clears the previous result. A failed test still shows the normal error notification, while the diagnostic details remain in the dialog. Lists and test results never reveal API keys or OAuth tokens. Leaving an existing inline key or Codex credential selection blank while editing preserves it. Models remain system-administrator managed, while Codex credentials are managed by the users or administrators allowed by each credential scope.

For Codex (legacy) and ChatGPT models, **Speed** offers **Default / Fast / Ultrafast**. The standard Responses `service_tier` parameter is saved with the model and applies to HTTP and WebSocket requests. Existing Fast settings become Fast; other existing models and new imports start with Default. Availability and usage or charges depend on the upstream model and account; unsupported options are not silently downgraded. The standalone CLI retains `--fast-mode` and `--no-fast-mode` as compatibility options.

## What if the session stops showing new replies?

If the session is still running, check whether a tool is working or an action needs your approval. While you wait for a model reply, MAR Agent automatically retries temporary connection failures, service overloads, and some interrupted responses. You don’t need to send the same message again. Each model request gets up to 5 attempts, including the first request.

- **No new content generated for 3 consecutive minutes:** MAR Agent cancels the request and retries if any attempts remain.
- **5 minutes of waiting without visible progress:** MAR Agent disconnects even if the model is still reasoning internally. A new reply, reasoning summary, or tool call counts as visible progress. If attempts remain, MAR Agent keeps the completed context, reconnects, and retries once with a fresh 5-minute window. It stops if this timeout recurs in the same step or no attempts remain.

Ordinary reconnects and blank output don’t restart the 5-minute timer. Time spent running local tools or waiting for your approval doesn’t count. A request that keeps making visible progress won’t stop just because it takes more than 5 minutes overall.

For Responses models, retries resend the current full context without reusing the previous server-side continuation. WebSocket retries open a new connection in the same session and run. When all attempts fail, the error shows the attempt and retry counts and the final cause. The next model request after a tool returns a result or you start a new run starts at attempt 1.

**If the session stops with `MAR_AGENT_MODEL_TIMEOUT`**, check whether the last action already took effect, especially after a file write or an external job submission. Then ask the Agent to resume the unfinished work in the same session. If timeouts recur, give your administrator the session ID, time of failure, and error code. Each minute spent waiting without visible progress generates a diagnostic record without message content. You don’t need to share conversation text or API keys.

## Conversation and auxiliary models

**Conversation model** is checked by default in the model form. Only enabled models with this option checked appear in work-mode and hosted-conversation Composers, Subagent choices, and template main-model choices. Uncheck it to reserve a model for dedicated Compact, session title generation, and prompt prediction. Configure each auxiliary use separately; model and credential permissions still apply. Conversation models can also serve these auxiliary uses. The enabled and session-title switches remain independent.

Models for MAR Agent child sessions must also have **Subagent support** enabled. A child session's model selector shows only currently available models enabled for both uses; the list is empty when none qualify. This switch does not restrict the main session's model choices.

Existing models retain conversation use, and new or catalog-imported models enable it by default. Changes do not interrupt executions already in progress. Later sends, continuations, or explicit selections using a model that no longer permits conversation use are rejected; select an available conversation model to continue. Conversation history is preserved.

## Prompt Tab model

Under **Admin → MAR Agent Models → Advanced → Prompt Tab**, save the global switch, model, and reasoning effort independently of Compact. The capability defaults to enabled without a preselected model. Users still need model and credential access and can control **Composer Prediction** under **Settings → Appearance** (on by default without a saved preference; an existing Off choice is preserved; Work mode only, saved immediately in the current browser). All four Work-mode Agents are supported. Node uses the MAR Agent SDK's standalone model interface with a result-tool schema to receive prediction data, without creating an Agent session or executing tools. See [Prompt Tab](../workbench/composer.md#prompt-tab) for interaction and data scope.

## Dedicated Compact model

System administrators configure the enable switch, an existing model, and reasoning effort under **Admin → MAR Agent Models → Advanced → Compact**. The setting applies system-wide; it is not on the System Configuration page. Enterprise selection prioritizes root-organization models. It is disabled by default, leaving the current conversation model responsible for compaction. Saved changes apply to subsequent runs, not an active execution.

Also enable **Unified Compact** in the current execution model’s form to use the system-wide dedicated model. This option defaults off: new, imported, and existing models without the setting keep their original model compaction. Child sessions use their own execution model’s option, not the parent’s. The dedicated summary model itself does not need this option enabled. Changes apply to subsequent executions. Older Nodes without support conservatively keep original model compaction.

If the Compact panel reports an invalid saved configuration after an upgrade, it does not load or migrate the old settings. A system administrator with write access can select a model and effort, then save a new configuration, or save with the dedicated model disabled. Until then, sessions use their current model for compaction.

The Node extension always uses a high-density Textual Continuation IR prompt; there is no standalone CLI flag. IR headings and keys use English, while natural-language values may follow the task language. Default compaction and fallback use the Core structured handoff prompt. The dedicated model generates an internal continuation summary without tools or changing the main conversation model. Both Workspace sessions and hosted conversations still require the execution user's model access and credential scope; enabling this setting grants neither. If the estimated input exceeds the dedicated model's window, the first request trims it to 90% of that window, potentially omitting older or lengthy evidence. An unavailable model, remaining context overflow, or failed generation falls back to default compaction with the current model. There is no second capacity-trimming retry of the dedicated model. Cancellation or the total compaction deadline does not trigger fallback. The summary is used for continuation, not displayed as public chat text.

MAR Agent summarizes older history while keeping the latest eight complete model rollouts and their tool results intact whenever capacity permits. It uses the amount of history added in those rollouts to decide when to prepare a summary, without a fixed cap on retained history. The summary is prepared and saved in the background without interrupting ongoing work. When the input window has only 10% or 30,000 tokens of headroom left, whichever is smaller, MAR Agent installs the summary before the next model request. It waits for ongoing generation or generates a summary if none is available. If keeping all eight rollouts would leave insufficient room to continue, it prioritizes freeing working space.

Manual Compact does not wait for the watermark. It uses a saved summary when available, or generates one from current history. An SDK call with a custom focus, such as `session.compact({ prompt: "Preserve the experimental results" })`, generates a new summary instead.

Background summary preparation stays off the timeline. When execution must wait, the timeline shows “Compacting context”; after successful installation, it shows “Context compacted” without revealing the private summary. After successful compaction with a retained tail, the Context indicator stays unknown until a foreground request reports usage. With no retained tail, it resets to `0 / window`. Background Compact usage counts toward costs but does not replace foreground context usage, Latency, or average output TPS.

## ChatGPT plan authorization

The **OAuth credentials** tab lists **Codex (legacy)**, **ChatGPT plan authorization**, and **X subscription** in one table. To add a ChatGPT credential, select **ChatGPT plan authorization** and an online Node on the computer running your browser. The Node must support local sign-in. Open its local sign-in link and complete authorization on OpenAI's page. A remote Node cannot receive this browser's loopback callback; cancel and select the local Node instead.

The local Node is only a temporary sign-in provider. Server stores the credential and owns token refresh. Other authorized remote Nodes can share it without signing in themselves. Personal, organization, and enterprise scopes use the same management and model-use permissions as Codex credentials. Reauthorization also needs a local Node and reuses the issued client ID. Cancellation or failure leaves the existing credential intact.

Models use the fixed public OpenAI Responses endpoint, not the legacy Codex backend. HTTP/1.1, HTTP/2, and WebSocket are supported. HTTP and WebSocket can use `previous_response_id` for incremental user and tool turns; WebSocket additionally requires one healthy connection. Reconnects or adapter rebuilds replay the necessary full history. Image generation with this credential is not supported. An optional SOCKS5 proxy applies to Node sign-in, Server refresh and catalog requests, and inference on execution Nodes.

A successful identity sign-in without plan-use permission is retained as **Unauthorized**. It cannot load models or run inference: sign in again and grant plan usage. This is not token expiry and never switches automatically to API-key billing. Legacy Codex private usage queries are unavailable for the new type. Its account identifier comes from verified identity; provide missing context-window limits when importing models. Tokens are never returned to the management page.

Select **Manage usage** in a ChatGPT credential's **Details** to open [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage) in a new tab, review plan or app limits, and adjust available settings. Make sure ChatGPT is signed in to the account associated with that credential. For `subscription_sharing_usage_limit_exceeded`, the chat error message explains the usage limit and asks you to open `https://chatgpt.com/settings/usage` in plain text, without an additional button or interactive link. Other HTTP 429 errors are not treated as exhausted plan usage.

## X subscription OAuth (experimental)

Under **OAuth credentials**, choose **Add OAuth credential**, select **X subscription OAuth (experimental)**, and enter a name, ownership, and optional SOCKS5 URL. Open the displayed xAI authorization page and enter the device code; no local Node is required. Check the authorization page and selected account before approving. The shared public OAuth client may appear as Grok Build. Inference access depends on upstream account and subscription eligibility; neither a payment amount nor a successful sign-in guarantees model access.

Use `socks5://[username:password@]host:port`, URL-encoding special characters. The same proxy applies to Server device authorization, token exchange, identity, refresh, catalog, usage and revocation requests, and to model requests from the execution Node. Proxy failures never fall back to a direct connection. Both Server and the execution Node must reach the proxy; `127.0.0.1` on a remote Node is not the Server's localhost. The browser authorization page uses the browser's own network, not this proxy. You can edit or clear the proxy later and inspect its full URL in credential details; do not share screenshots containing proxy passwords.

After signing in, load and import the catalog, or create a Grok model, select the credential and enter a model ID. Inference uses `https://cli-chat-proxy.grok.com/v1` with a choice of WebSocket or HTTP/1.1 SSE; new models and catalog imports default to HTTP/1.1 SSE. Responses continuation is off by default, so both transports send full history. You can manually enable `previous_response_id` with either transport. Support depends on the upstream and account; enabling the setting is not a compatibility guarantee. Transport and continuation support on the subscription proxy are not guaranteed. A missing reference falls back once to full history; other failures retain diagnostic details. Speed tiers, HTTP/2 and image generation are unavailable for this connection. Models still use the X subscription OAuth credential, not a developer API key; catalog, identity and usage queries remain on the subscription proxy. Upgrading Server moves subscription models mistakenly configured with the developer API URL back to the subscription proxy while preserving other settings and clearing old model test results. Hosted Web Search can be toggled on the model form; new models and catalog imports enable it by default. Existing models keep their saved value; edit, enable the checkbox and save to turn it on. Re-importing creates independent models rather than modifying existing ones. The execution Node must advertise support for the new Responses parameter capabilities; otherwise upgrade Node.

Choose **Query usage** in credential details to manually load the current used/remaining percentage, weekly/monthly period, reset and query times, and the separate additional USD balance. Missing values display as a dash, not zero or unlimited. MAR does not estimate remaining tokens or display nonexistent token totals. A failed usage query does not imply inference is unavailable. Usage is not polled automatically and is cleared when details close. Upstream accounts may have additional paid balances; MAR does not top up or change billing settings and does not guarantee that subscription calls never incur extra charges.

Server stores and refreshes tokens; the execution Node receives only short-lived access credentials. Sign in again when authorization expires. Deleting an unreferenced credential attempts to revoke its upstream refresh token and reports revocation failure. This integration depends on a changeable subscription proxy protocol and is not recommended for production tasks requiring a stable SLA.

## Configure Codex credentials and the model catalog

Every user can open **Admin → MAR Agent Models** for **My model order** and the Codex credentials they may manage; only system administrators see the **Models** tab used to configure models. A regular member can create only a personal credential. An organization administrator can also select an organization in their managed subtree, and a system administrator can select an organization or the entire enterprise. A personal credential is visible only to its owner, an organization credential is visible only to system administrators and organization administrators whose managed subtree covers it, and an enterprise credential is visible only to system administrators. Select **Add OAuth credential** and choose **Codex (legacy)**, enter a name, scope, and optional SOCKS5 proxy, then start device sign-in. This proxy applies only to Codex OAuth requests, model-catalog requests, and Codex model requests that reference this credential. The system polls automatically at the Server-provided interval, and you can select **Refresh sign-in status** while waiting to query immediately. A credential is stored only after sign-in, token exchange, and account validation all succeed. Cancelled, failed, or expired attempts create no credential.

The credential list and Details show the current access token expiry and the earliest refresh time supplied by ChatGPT. An unknown earliest refresh time appears as a dash; neither timestamp is the refresh token expiry. While refresh authorization remains valid, Server renews near-expiry tokens automatically. Nodes also renew access tokens and runtime tickets during long tasks without waiting for another model call, with bounded retries after temporary failures or unchanged near-expiry tokens. Persistent disconnection or invalid credentials still require recovery or sign-in. Manual refresh can request renewal before that time; the upstream response decides whether renewal succeeds. Automatic renewal still respects the earliest refresh time. Actual renewal immediately updates the list and open Details with the new expiry, earliest refresh and last-refresh time. The action column provides **Details**, **Edit**, **Test**, and **Remove**. **Edit** can change the name, scope, and SOCKS5 proxy. Narrowing a credential scope is rejected while an existing model grant remains outside the proposed scope; narrow those model grants first. Details fetches that credential separately, displays the complete SOCKS5 URL verbatim, and provides refresh, sign-in-again, query-usage, and model-catalog actions. **Query usage** displays lifetime tokens, usage on the previous Los Angeles day, the total for seven consecutive calendar days, the current used percentage and reset time for each quota window, and the query time. The previous day’s date and UTC offset appear in smaller text below its usage value. If no bucket exists for yesterday, that date still appears while usage shows a dash; an older bucket is never substituted. A bucket for the current Los Angeles day remains excluded from the seven-day total. Statistical days roll over in `America/Los_Angeles`: `UTC-07:00` during daylight saving time (15:00 in UTC+8) and `UTC-08:00` during standard time (16:00 in UTC+8). The system does not poll usage automatically, and closing Details discards both the complete proxy string and the usage result. A credential referenced by a model cannot be removed until that reference is changed or removed. The page never displays custom metadata, imported-model counts, access tokens, refresh tokens, ID tokens, the raw upstream usage response, or a FedRAMP flag.

Select **Load model catalog** to read the live Codex catalog visible to that credential. Each row shows the reasoning efforts supported by this system, including `ultra`, the catalog-provided or normalized default effort, and any genuinely unknown upstream efforts. Select the models to import and provide a context window only when the catalog omits it; a missing maximum-output value does not create an input field. The catalog has no availability switch, and imported models are enabled with the catalog default. Configure transport and Responses continuation later in the model view. Every Codex or ChatGPT catalog import creates a new independent model, even for the same credential, upstream model ID, display name, and ownership. Existing models and grants remain unchanged; new models use the import defaults and do not inherit existing settings or grants. If the live catalog changes, the page asks you to review the refreshed catalog before retrying.

## Configure model access

New models are **Restricted** by default. Models that existed before this access feature are migrated as **Public**. The **Access** column shows the current state:

- Granting access to the **Entire enterprise** makes the model public.
- Without an entire-enterprise grant, access can be granted separately to users or organizations and the model remains restricted.
- System administrators can always manage every model regardless of model-grant records, but actual use still requires the user to be inside the bound credential scope.

Select **Grant** on a model row to view, add, or revoke grants. A model's grant range must be fully contained by the bound credential scope; for example, a credential owned by an organization cannot be granted to a user or organization outside that subtree or to the entire enterprise. A regular user's new-session model catalog contains only redacted models that are enabled, granted to that user, and backed by a credential whose scope contains that user. The main Agent and its subagents receive the same authorized model set.

Disabling a model rejects subsequent new sessions, messages, and session commands. Revoking a user's grant, moving the user outside the credential's organization scope, rebinding or unbinding the model credential, or making the credential unavailable also causes every subsequent runtime credential resolution to be rejected. Work already accepted by Node and no longer requiring credential resolution is not forcibly terminated. When an existing MAR Agent conversation is opened and its saved model is no longer in the current catalog, Web automatically saves the first available model and switches the reasoning effort to that model's default. If the catalog is empty, Web does not switch to another Agent. A model can be deleted directly without disabling it or waiting for active tasks. Executions that already obtained the configuration can continue, while later model resolution fails as not found.

## Sessions and permissions

For tool-based work beyond a quick lookup, MAR Agent is guided to briefly explain its approach before starting. During longer tasks, it shares progress, findings, changes of direction, or blockers when useful to you. These updates appear in the conversation, not after every command or at fixed intervals. To redirect ongoing work, see [sending and steering messages](../workbench/composer.md).

Nodes offer **Auto** and **Full access**. New ordinary work sessions default to Auto; existing sessions retain their saved setting. Entering a Goal never upgrades MAR Auto to Full access. The standalone SDK/CLI still defaults to Full access, and hosted conversations keep their existing isolation and permission policy.

Auto uses the current model's judgment. Routine work proceeds, as does work whose target, scope, and material effects the user has explicitly authorized. Sensitivity alone is not a reason to ask again. Ask only when a material authorization question remains; deny is reserved for an effective prohibition or extreme danger whose impact cannot reasonably be bounded. Authorization carries across tools, retries, turns, and delegation. Reassess only if the scope or effects materially change or the user withdraws authorization.

The session tools `thought`, `todo`, `sleep`, `skill_load`, and `tool_search` do not show an Auto `permission` field to the model. MCP tools found by search still use the ordinary policy.

For Code Mode, the model is guided to declare ask/deny for the whole outer `code_exec` call. A nested deny skips only that tool and returns `error: MAR_AGENT_PERMISSION_DENIED` with a short `message` in the result data. It does not throw a JavaScript exception or end the cell; check the result before dependent steps. The denied tool is still recorded as failed. Other errors keep their existing behavior.

Ask waits online through the tool approval card, showing the public reason, command/arguments/code, working directory and expiry. Allow executes the captured original call; concurrent requests are decided separately. After 10 minutes without a decision, the request expires without executing and is not treated as a user rejection. Rejection, expiry and model-declared deny fail only that call; the model can continue within remaining authorization or stop naturally, but must not retry or route around a user refusal. Cancelled, decided or expired cards cannot execute. Goals and schedules retain existing Node policies. Standalone SDK/CLI hosts without an online channel stop on ask; later instructions do not replay the old call.

An accepted [Steer message](../workbench/composer.md) withdraws foreground calls still awaiting approval. The original card shows **Withdrawn**, the old call does not run, and the same turn continues with the new message once the tool batch settles. Queued messages do not withdraw approvals, and earlier Allow or Reject decisions are unchanged.

**Auto is neither an operating-system sandbox nor an independent safety reviewer.** Full access omits Auto self-assessment. Both retain Host path/resource validation and use the Node service account's actual permissions. Use a dedicated low-privilege account and appropriate Workspace and host permissions.

Native session records are stored under `~/.mar/agent/sessions/` for the Node service account; Server does not store conversation bodies. MAR Agent supports Plan, Compact, question, MCP, images, and subagents. The model can use the `todo` tool with `action: read | write` to read or replace the current session checklist; an empty list clears it. Todo updates appear as checklists, and existing session checklists and history remain compatible. Each subagent is an independent persistent child session with its own history and parent relationship, while the default session list shows only user root sessions. Agent Network supports three levels: root, child, and grandchild; a fourth level is not supported. Continuous tasks use Node's shared Goal workflow and are not reimplemented inside the Agent SDK.

MAR Agent scans standard Skill directories under HOME and the Workspace and initially gives the model only each Skill's name and purpose. The agent uses `skill_load` when it needs a Skill; users do not need to name it. The tool adds guidance to the model's context rather than printing it as tool output. Context GC keeps the latest loaded version of each Skill. Compact drops guidance covered by its snapshot and retains applicable guidance loaded afterward. The agent can reload a Skill when needed. Workspace Skills take precedence over same-named user Skills, followed by SDK built-ins. Project guidance cannot change tool parameters or host permissions.

### Command environment

`exec` enables login initialization by default. Bash reads the first readable file in its native order: `~/.bash_profile`, `~/.bash_login`, then `~/.profile`. It also loads a readable `~/.bashrc` when `BASH_ENV` is unset or empty. PowerShell loads its native startup configuration by default. These files belong to the Node service account, not the browser user. Configuration is read on every command start; hosted conversations read only files visible inside their isolated environment, never the host account's configuration.

To skip login initialization, ask the Agent to use `exec({ command: "…", login: false })`. A login Shell is still noninteractive. If a toolchain PATH appears after a noninteractive `return` in `.bashrc`, put that shared environment configuration in a login profile or before the early return. MAR does not bypass that guard, and an `export` in one command does not update Node or subsequent independent commands.

### Advanced subagent control

Node Agent Network does not impose the old 16-child creation or concurrency limits. The independent SDK Subagent extension retains its own admission policy.

The collaboration tools are `agent_start`, `agent_send`, `agent_wait`, `agent_stop`, `agent_list`, and `agent_view`. `agent_start` takes a text task and a nonblank title and returns an `agentId` without waiting for completion. It creates a direct child by default. Use `relation: "peer"` for an independent Session that does not automatically report back; wait or send a message using its returned Agent ID. Peers can use an authorized, enabled conversation model; children also require Subagent support. See [marctl](../operations/marctl.md) for the CLI equivalent.

`agent_send` can deliver a text message, update a Goal, or decide an approval for an authorized session; its delivery intent can replace the current execution. `agent_wait` defaults to waiting 30 seconds for direct children to finish; `waitMs=0` reads a snapshot and positive values use the requested duration. `agent_stop` takes only the session ID, stops its current execution, and clears its Goal; list and view discover authorized sessions and their status.

`agent_view` accepts only `agentId` and returns state, the current Goal, and bounded recent activity without Run or Execution IDs and without reading session history. Use the separate `marctl agents history <session-id>` command for paginated records when needed. `marctl agents view` follows the same state-query boundary.

If the target is idle and has no current or retained execution, `agent_wait` reports `AGENT_IDLE` with “Agent is idle; there is no execution to wait for.” This does not mean the session is missing or the task failed. An idle session with a retained terminal execution still returns that execution's result. An untargeted wait with no children reports `AGENT_WAIT_NO_TARGETS`; a missing explicit target reports `SESSION_NOT_FOUND`. Waiting does not start an idle session.

Within the same authorized Node and Workspace, messaging, explicit waits, Goals, stopping, approvals, and marctl session settings are not restricted by parent-child relationships. Target Run and queue ownership, model access, and resource authorization still apply. Sending does not establish automatic subscriptions to unrelated sessions.

Unread public child messages and new terminal results are delivered automatically before the parent's next normal model request, including direct children created through the native Extension API. The parent need not repeatedly use message waits to check progress. Delivery does not wake an idle parent or postpone a normal final answer: join results required for delivery before finishing, and use `agent_wait` when genuinely blocked. Automatic delivery and model waits share their observation position, so subsequent waits do not repeat already delivered message bodies or terminal evidence. Child content is context to verify, not new user instructions or authorization.

Node retains the latest 10 unread updates per parent-child observation relationship across executions. Overflow removes the oldest records, and `omittedUpdates` reports omissions since the last confirmed observation. This count belongs to the relationship, not to a particular execution. Confirmation clears the delivered notice; full public history remains available on demand. The window does not retain unlimited unread content.

Node's native `agent_send` accepts a `delivery` parameter of `STEER` or `QUEUE`. Messages with text default to `STEER`, including `marctl agents send <id> -m <text>` from other Agents. Goal-only updates and approval decisions do not involve message delivery. Prefer STEER for timely communication; reserve QUEUE for deferred input explicitly requested by the user or recipient. It is consumed after current work and earlier queued inputs finish, and with an active Goal it is not consumed until that Goal exits. Acceptance does not guarantee immediate processing.

An accepted message normally needs no separate receipt acknowledgment, request for one, or immediate Session view just to confirm receipt. Parent and child Agents should preferably advance meaningful, non-overlapping work in parallel; waiting is generally useful once no other local task work remains and a required result is needed to unblock or finish. Necessary results, clarification, blockers, conflicts, and decisions still belong in the collaboration.

Native `agent_list` accepts only `scope`, an optional title fragment `query`, and `limit`. Omit `scope` or choose `tree` to list the current session's containing collaboration tree, including registered, authorized roots, ancestors, peers, and descendants; idle sessions and sessions with completed executions remain visible. Choose `active` for running or sleeping sessions in the current Workspace. Recent conversations, enabled Goals, and nonempty queues do not imply activity. Reuse known session IDs directly; titles do not automatically select or route to a target.

`query` filters titles within the selected scope, ignoring surrounding whitespace and case and normalizing compatibility characters such as full-width letters. `limit` defaults to 10 and cannot exceed 100. Results contain `scope`, `currentAgentId`, flat `sessions`, and `truncated`; each entry contains only `id`, `parentSessionId`, `title`, and `status` (`RUNNING`, `SLEEPING`, or `IDLE`). Both scopes put active Sessions first, then sort by recent activity descending; parentSessionId preserves tree relationships. A parent may be absent because of filtering or authorization. No matches produce an empty list; results exceeding limit are marked truncated, without a cursor or pagination. Narrow the scope with query when needed. Listing does not scan native Agent session histories, resume executions, or establish subscriptions. `marctl agents list` uses the same arguments and result fields. Without a current Session, a standalone terminal defaults to active with currentAgentId null; explicit tree requires Session context.

```js
await tools.agent_list({});
await tools.agent_list({ scope: 'active', query: 'review', limit: 20 });
```

`sleep({ durationMs })` provides a bounded delay of 1 to 1800000 integer milliseconds (up to 30 minutes). Accepted user input or an unread public subagent message ends the wait early; messages are then automatically injected and marked read through the normal path, without repeated wake-ups. It does not monitor external conditions or wake on process or cell completion; use the corresponding wait for an existing resource. The model always calls `sleep` directly, never inside a Code Mode cell.

`agent_wait` selects authorized targets through an `agentIds` array, including a single target:

```js
agent_wait({
  agentIds: ['a', 'b', 'c'], // Replace with IDs returned by agent_start.
  mode: 'all',
  waitFor: 'completion',
  waitMs: 300000
});
```

`agentIds` must contain 1–8 distinct IDs. Use `agentIds: ['id']` for one target; `agentId` is no longer accepted. `mode: 'any'` (default) returns when any selected target satisfies the condition; `mode: 'all'` waits for every target. `waitFor: 'completion'` (default) waits for terminal states; `waitFor: 'message'` waits for each target's latest unread public message or terminal state, not ordinary tool activity. Failed, cancelled and interrupted turns are also terminal, not successful. An explicit group shares one timeout and returns `agents` in input order, an overall `waitOutcome`, and `pendingAgentIds` for unmet conditions; a timeout can include partial results. `waitMs=0` returns status snapshots without reading or consuming unread messages. A timeout or cancelled wait does not stop child tasks. Omitting targets still selects only from direct children and returns the selected target in `agents`; single-target marctl commands are unchanged.

Native collaboration tools use the same compact result for direct calls and Code Mode `data`: target identity, actual operation status, new messages or terminal conclusions obtained by waiting, and partial failures, unknown outcomes, and error codes remain available. Internal audit receipts, queue item IDs, and internal execution identifiers are omitted. The optional `goal` in `agent_start` and `agent_send` is a persistent objective across executions, separate from the current message. Omit it or pass `null` to leave it unchanged, use `objective` to set or replace it, or use `clear` to remove it without stopping the current execution.

<a id="collaboration-whiteboard"></a>

### Whiteboard

Every Agent keeps its own whiteboard and can explicitly follow one other board. Starting an Agent, setting a Goal, or sending a message does not create a new follow or switch an existing one.

The board identifier, `boardAgentId`, is the owning Agent's ID. Read a board in the same workspace by that ID, even when its owner is idle. Omit the ID to read your own board. Reads return the contents and up to ten recent change summaries without changing your follow or write access. Use `join` with an active board's `boardAgentId` to start or replace your follow. Use `whiteboard({ action: 'leave' })` to stop following without deleting content or affecting your own board. Use `update` with the ID of your own board or a board you actively follow.

Your own board and any board you actively follow are supplied automatically. Edits can wake sleeping subscribers but do not start idle sessions. When the board owner finishes their current work, followers stop receiving updates, but they can still read the board by ID. A follower still working in the same run can rejoin the active board or reconnect when a new message from a participant using that board takes effect. Followers do not carry old follows into a new run.

### Web search and fetch

When Hosted Web Search is enabled, both Auto and Full access use the selected model service's native hosted search without a client permission declaration; self-hosted search is not exposed at the same time. Otherwise MAR Agent uses the SearXNG service bundled with Server Compose. Web Fetch connects directly from the Node, does not read model credentials, and never inherits the SOCKS5 proxy configured on a Codex credential. It can reach any HTTP/HTTPS IP address or domain available from the Node, including intranet resources. It accepts self-signed or otherwise untrusted HTTPS certificates by default; set `MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS=0` in the Node service environment to enforce certificate verification.

Node injects Web tools for the current Execution; they are not built-in Agent SDK network capabilities. `web_search` returns bounded search snippets. `web_fetch` uses Chromium to open a URL, or reads and finds literal text in an existing page reference. HTML is converted to bounded Markdown reading windows, with references and continuation cursors visible in the tool result. References are limited to the current session; reopen the URL if a reference expires. Web content is untrusted external data. Each Node fetches at most four pages at a time; excess requests wait in first-come, first-served order instead of failing immediately with a busy error. Queueing, browser rotation, and fetching share a 30-second deadline; expiry returns a timeout error, and cancellation removes the waiting request. HTTP errors, network failures, timeouts, and unreadable pages are reported in that request’s result without cancelling independent reads; invalid input, permission errors, execution cancellation, and runtime setup errors still fail the tool call. Shared Chromium closes after 30 minutes idle or, after one hour of use, once active fetches finish; new requests also queue during rotation, and it starts again on demand. Each child agent receives the search directory for its selected model rather than inheriting the parent model’s choice. Browser reads do not share user login state or cookies, expose no click, login, arbitrary-script, or download API, and do not automatically fall back to another fetch backend. Hosted conversations with network policy `NONE` receive neither Web tool; web-enabled hosted reads always verify HTTPS certificates.

Node prepares Chromium during installation/upgrades, never during startup or fetching. If it cannot start, check the service account cache and Linux system libraries. See [Install and Register a Node](../deployment/node-installation.md#web-fetch-browser-preparation).

## Connector configuration and image generation

Under **Admin → MAR Agent models → Connectors**, the list shows only existing instances you can manage. Select **New**, choose a built-in connector and its owner, then configure it and select **Create**. ImageGen and Speech Tools each have at most one instance per personal or organization owner. Authorized administrators manage organization instances and grant connector use. For script connectors, credential handles are not a security sandbox: other commands in the same execution may also read the raw API key or proxy credentials available to the script. Use dedicated, quota-limited, rotatable credentials. Connector configuration is independent of MAR Agent text models, the OAuth credential catalog, Compact, Skill installation, and MCP configuration.

**Speech Tools** is available only in regular workspace runs. Enter the OpenAI API keys for transcription and synthesis separately, choose a default voice (initially `alloy`), and optionally set a shared SOCKS5 proxy. Both commands share grants and switches. Transcription uploads selected audio; synthesis sends selected text.

Ask the Agent “Which voice is the default, and what other voices are available?” Listing voices generates no audio. Say “Read this text in `marin` just this once” to override the default for one recording. If a voice is unavailable, choose another one from the list.

For trimming, conversion or loudness adjustment alone, the audio-processing skill uses `ffmpeg` and `ffprobe` locally on the Node without uploading files. If they are missing, contact the Node administrator; transcription and synthesis still work. After upgrading, create the new instance and review grants and target switches. Separate legacy instances are not merged automatically.

Saved API keys are never shown. Leave a key blank when editing to keep it. Only users who can manage the instance can view its saved SOCKS5 proxy in the editor. The proxy is masked by default. The eye button reveals the full address, including any username and password. Clear an optional proxy and save to connect directly. Neither the list nor the details show keys or proxy addresses.

Switch off **Enabled** to disable the instance on all nodes and workspaces. If you switch off only **Enabled by default**, you can still enable it on individual nodes or workspaces. Enabling an instance by default does not grant access.

**ImageGen** uses either an OpenAI API key or Codex OAuth. API keys support an optional SOCKS5 proxy. Codex OAuth selects an existing Codex credential. Changing the owner during creation clears entered secrets and the selected credential. Changing the authentication type discards values and validation state from the inactive branch. If your saved provider is no longer supported, select a new authentication method and supply its credentials.

In Node or Workspace details, set **Activation** to **Default**, **On**, or **Off**. With **Default**, a Workspace follows its Node and a Node uses the instance default. These settings do not change instance parameters or grants. Shared targets omit personal instances, but your personal image generation default can still take precedence over organization defaults. If **Effective** shows **Shadowed** or a pending version review, the instance is not active. A disabled, unauthorized, incompatible, or unsynchronized connector remains unavailable.

Run preparation resolves connectors by user authorization, target scope, and overrides. Workspace settings take precedence over node settings, then defaults. Within the highest enabled layer, a personal instance wins over an organization instance, and a child organization wins over its ancestors. If unrelated organizations still tie, the instance with the lowest organization ID wins. Other enabled instances appear as **Shadowed**. Custom connectors compete by manifest ID and never replace built-ins. An unavailable connector or failed tool call never falls back to another owner, provider, or API; other available connectors and text tasks can continue. The built-in `cr-imagegen-imagegen` Skill guides image generation and editing, which the Agent performs only when requested or explicitly authorized.

Each call generates or edits one still PNG. GIF generation and editing are not supported; previously saved GIFs remain viewable. OpenAI can request a transparent background when the selected model supports it.

<a id="custom-zips-and-user-api-keys"></a>
<a id="custom-connector-development"></a>

### Custom connector development and publishing

The Agent sees connector and Skill summaries automatically. For an `office` connector with `skills/pdf/SKILL.md`, the installed Skill is `cr-office-pdf`. Load it directly with `skill_load({name:"cr-office-pdf"})`. If something goes wrong, use `connector_load({name:"office"})` to check the connector details in its root `SKILL.md` for troubleshooting. Resolve bundled resources against `baseDirectory`; commands still start in the Workspace. Custom packages without configuration or credential bindings can declare `["RUN", "HOSTED"]` to support [conversation templates](../administration/conversation-templates.md).

Reserve the top-level `scripts/` directory for environment setup, checks and diagnostics. Put workflow scripts in the owning Skill’s `skills/<name>/scripts/` directory. To register a command, set `scripts[].file` in `connector.json` to the full package-relative path. Unregistered scripts are resources. Packaging a script does not run it.

On Windows, connector commands support common shebangs such as `#!/usr/bin/env node` and `#!/usr/bin/env python3`. A `.py` file without a shebang prefers `python`; a `python3` shebang prefers `python3`. The wrapper checks the other name only if the preferred executable is missing or cannot run Python 3. MAR does not install Python automatically or retry a failed script. Shell scripts require the corresponding `sh` or `bash` interpreter.

Keep each new connector’s root `SKILL.md` concise and self-contained. Describe what it does and how to use it. If no extra dependencies are needed, say so. Otherwise list required and optional programs, resources, runtime versions, Python and npm packages by workflow, with a short example of how to install and verify them on the execution Node. Report only confirmed missing dependencies and the operations they affect. Older packages without this file still work.

Synchronization never installs dependencies. In a regular workspace, the Agent may install dependencies only if you explicitly request it and existing permissions allow it. Hosted conversations do not support installation. Contact the Node administrator about missing dependencies.

**For Node administrators:** Provision dependencies once on the execution Node. Personal workspaces use `$HOME/.mar/packages`. Put independent programs in `apps` and relative links or wrappers in `bin`. Use `python/<major.minor>` for Python modules and `npm/node_modules` for CommonJS. MAR Agent appends directories without changing your login configuration. It adds `bin`, `python/<major.minor>/bin` and `npm/node_modules/.bin` to the end of `PATH`, in that order. It appends the matching Python directory to `PYTHONPATH`, the CommonJS directory to `NODE_PATH` and `share` to `XDG_DATA_DIRS`. Use `echo "$MAR_PACKAGES_HOME"` to see the root for this run. Native ESM imports do not search `NODE_PATH`. Prefer system packages for LibreOffice, Pandoc and fonts.

Shared Python packages are defaults for tasks such as document processing. They match the Node service’s Python version, which may differ from your project’s. Projects can use venv, uv or Conda. Activating an environment may leave `PYTHONPATH` intact. For isolation, override or remove it in the project command, for example `env -u PYTHONPATH .venv/bin/python main.py` in a POSIX shell or `Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue; .\.venv\Scripts\python.exe main.py` in PowerShell.

To serve both workspaces and hosted conversations on Linux, publish reviewed, root-owned releases under `/opt/mar/releases/<version>`. Make the tree and parents non-writable by group and others. Point `/opt/mar/packages` at the release and keep the previous target until active runs finish. Never include secrets or user files. This takes precedence over personal packages. Only runs with an authorized template connector receive the read-only runtime at `/runtime/packages`. The sandbox does not inherit the host account’s home directory.

In **Connectors → New**, choose **Custom connector** and an owner, select a ZIP package and click **Create**. Configuration opens after installation. If the version has changed, review the current version and open **Edit** manually. Canceling leaves the instance disabled for later configuration.

New instances start with both switches off. Review the source and scripts first: scripts can access the workspace and credentials available during the run. In **Edit**, switch on **Enabled**, then choose where to use the connector:

- Switch on **Enabled by default** to let authorized targets inherit it. Personal packages are limited to your own personal nodes and workspaces.
- To limit use to selected targets, leave **Enabled by default** off and choose **On** in each node or workspace’s details.

After saving, check **Effective** and **Node sync** in the target’s details. Workspace settings take precedence over Node settings. An explicit **Off** overrides the default.

To replace the package, check the connector and version in the list, select **Update version** on that row, and choose the new ZIP file. Confirming with **Update version** publishes the package immediately without changing its owner. If the outcome is unclear, refresh the list and check the version before retrying. If the instance has saved credentials, is enabled by default, or has any target set to **On**, a manager must sign in, review the new version, confirm trust in **Edit**, and save before distribution resumes.

The web installer needs no user API key. To call the MAR API from another application, open **Settings → API key management**, create a key and select the single **Connector management** permission to view, upload, publish updates, edit configuration and delete instances. Set an expiry or keep it valid indefinitely. Save the value in a secret manager when creating or rotating it; it is shown once. Rotation invalidates the previous value. Revoke exposed keys. Each key can work with multiple packages you currently manage. It cannot manage keys, read runtime secrets or register a Node.

Give an agent the HTTPS server address via `MAR_SERVER` and securely inject `MAR_USER_KEY`. Never put the key in a package, prompt or log. Save this as `connector.json` in an empty directory:

```json
{
  "id": "hello",
  "name": "Hello",
  "version": "1.0.0",
  "configVersion": 1,
  "manifestVersion": 1,
  "runtimeApiVersion": 1,
  "scenes": ["RUN"],
  "scripts": [{ "name": "hello-greet", "file": "skills/greet/scripts/hello.sh" }]
}
```

```sh
mkdir -p skills/greet/scripts
printf '%s\n' '# Hello' 'Use cr-hello-greet to print a greeting. Requires a POSIX shell and no additional packages. If the command is missing, check Node synchronization.' > SKILL.md
printf '%s\n' '---' 'name: greet' 'description: Print a greeting.' '---' 'Run hello-greet.' > skills/greet/SKILL.md
printf '%s\n' '#!/bin/sh' 'echo hello' > skills/greet/scripts/hello.sh
zip hello.zip connector.json SKILL.md skills/greet/SKILL.md skills/greet/scripts/hello.sh
base="$MAR_SERVER/api/connectors/uploads"
curl --fail -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base"
curl --fail -H "Authorization: Bearer $MAR_USER_KEY" "$base"
```

Uploads default to personal ownership. Append `?organizationId=17` to the POST URL for an organization you manage, substituting its ID. To update, increase the three-part numeric version, rebuild the ZIP and run `curl --fail -X PUT -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base/$instanceId"` using the instance ID from the receipt or list. Upload publishes immediately. Updates replace only the package, preserving settings, credentials, grants and target overrides. Incompatible configuration contracts are rejected. A user API key cannot confirm trust.

With the same key, GET `/api/connectors/instances` for the revision and PATCH `/api/connectors/instances/:id` with `{"expectedRevision":1,"expectedVersion":"1.0.0","configVersion":1,"config":{},"enabled":true}` using current values. The example enables the instance only. Include `"defaultEnabled":true` in the PATCH request to enable it by default as well. Omitting the field keeps the existing setting. Omit credentials to keep them. A user API key cannot retrieve saved credentials or proxies. DELETE `/api/connectors/instances/:id` with `{"expectedRevision":1}` to remove the instance, its custom package, grants and overrides.

Both the ZIP and its expanded contents are limited to 10 MiB each, with up to 1,024 files. Keep the manifest at the root. You can include README, LICENSE, references and scripts. Commands and Skills need no fixed prefix. Only declared scripts register as commands. No host entry points, tools, Codex or embedded secrets. For `credentials` and a flat `configSchema`, mark static secrets write-only and list the required names on the script. For proxies, use `format: "socks5-url"`, `writeOnly: true`, a `SOCKS5_URL` binding and no default. Do not reuse another write-only field’s name as a credential alias.

The example `hello-greet` command only prints a greeting. It neither needs nor receives a handle. If you add runtime configuration or bind credentials the script uses, the Node derives the handle variable from the command name: `NODE_CONNECTOR_HELLO_GREET_HANDLE`. Enable only trusted code: other commands in the same execution may also read raw credentials. Use the handle as a bearer token for GET requests to `/config` and `/credentials/<name>` at `NODE_CONNECTOR_ENDPOINT`.

## Code Mode tool orchestration

For JSON tool calls, `code_exec` takes JavaScript source in `code`, for example `{"code":"observe.text(1);"}`. `apply_patch` takes the complete Patch text in `input`, including in `tools.apply_patch({ input: patchText })`; `patch` is not a supported field for new calls. When either tool is exposed as freeform, send its text directly without a JSON wrapper. Missing-field and type errors identify the required field or the expected and actual types without echoing argument values. Existing completed tool calls retain their recorded arguments during history replay and are not executed again.

All six Agent collaboration tools support direct and programmatic calls. Code Mode Only exposes them through the cell without a separate dual-exposure setting. Child agents use the Code Mode setting of their selected model.

Code Mode is disabled by default. MAR Agent exposes a restricted JavaScript orchestration cell only when **Code Mode** is enabled for the selected model and the Host supports execution. The main Agent and Subagents use their respective model settings; protocol type does not imply support. A cell can compose permitted tool calls and emit only the results needed, reducing intermediate model round trips. Enabling the switch defaults to **Code Mode Only**: programmatic tools, including single-tool operations, use `code_exec` by default; direct-only tools and tools explicitly exposed in both places keep their direct entry points. Disabling it restores ordinary direct calls. Only controls tool exposure and model guidance, not additional permissions; dispatch still follows caller permissions, discovery state, and Host policy. Configuration changes apply to the next execution, not one already running.

With Code Mode enabled, the model can start a command with `exec` directly or `tools.exec` inside a cell. It can wait for the same process by `processId` with `exec_wait` directly or `tools.exec_wait` inside a cell. A new `poll` that starts waiting takes over live output from an older `poll` for the same process. The older call returns normally with `waitOutcome: interrupted` and `reason: superseded`, without consuming incremental output or stopping the process or cell. `code_exec_wait` uses a `cellId` to wait for or cancel the cell itself. `apply_patch` also supports both entry points.

A successful cell can use `state` to pass small JSON values to later cells and executions in the same session. Successful compaction clears this state, and cells started before it cannot write old state back. Compaction does not clear the Todo list or undo completed tool actions.

Each cell uses a fresh QuickJS WASM runtime in a Host-managed worker process. Top-level `await` and `Promise.all` are supported; Node globals, module imports, native file/network APIs, and `console.*` are unavailable. Use `observe.result(result)` to register an unmodified complete tool result or caught tool error; use `observe.text(value)` for derived values and `observe.image(value)` for images. Observation selects evidence for the model; it does not prove the model read or inspected it. There is no `out` alias. Files, commands, and network access require explicit `programmatic` permission on `tools.NAME(input)`, retaining each tool's own authorization and safety checks. Results use a shared envelope: raw file text is in `result.data.results[0].text`, not the line-numbered `content` display.

`code_exec`, `code_exec_wait`, `question`, and direct-only tools cannot run inside a cell. Ordinary external MCP tools have programmatic permission by default; explicitly direct-only tools remain direct. In Code Mode, use `tools.tool_search` to find deferred tools. The SDK supplies matching definitions separately without requiring an observation or changing the current cell. Discovered tools are available from the next model request. When Code Mode is off, use `tool_search` directly. Await every tool call. Language isolation does not replace Host file permissions, process controls, or OS sandbox policy, and does not make writable tools read-only. Input and text output are each limited to 1 MiB, with up to 128 tool calls per cell. Synchronous JavaScript execution has a 120-second budget; asynchronous tool waits do not consume it, and cells have no fixed wall-clock deadline. Cancellation, timeout, or output limits may follow completed operations; failure does not roll back changes.

After starting a background process, pass the returned `processId` to `exec_wait`. It defaults to waiting and also supports `action: "write"` and `action: "cancel"`. Waits inside a cell still follow individual tool timeouts and Host policy. `exec` no longer accepts the old `action` parameter. The initial wait defaults to 30 seconds and polling with `exec_wait` defaults to 60 seconds; both are capped at 300 seconds. Explicit `yieldMs` values below 10000 ms, including 0, use a 10-second window. The wait returns sooner if the process finishes. Cancelling a wait does not terminate the process, and wait windows do not extend the process timeout.

After a process exits and its output is finalized, it no longer occupies a Local Host process slot. Uncollected results have a separate retention limit. If you need the output, retrieve it promptly with `exec_wait`: older results may be evicted.

Background cells are Session warm resources. Both the initial `code_exec` wait and the follow-up `code_exec_wait` default to 30 seconds. Explicit wait values do not change nested tools' wait windows. `cell.yield_control()` ends only the current wait and flushes available output; JavaScript continues in the background. An optional first line `// @options: {"yieldMs":30000}` sets the initial wait window; the Runtime fixes the output budget. Use direct `code_exec_wait` with the returned `cellId` for incremental output or completion; `action` defaults to `poll`; `action: "cancel"` explicitly stops the cell. Ending or cancelling a model Execution does not stop a registered cell. A later Execution can take it over using retained-resource hints. Session resource cleanup, timeouts, and Host disposal stop cells; JavaScript execution is not restored after a process restart. Terminal results have a bounded cache, with repeat reads marked `cached: true`.

A later Execution can wait for a background cell and retrieve its results, but the cell does not inherit that Execution's collaboration identity. Once the original Execution ends or is cancelled, new `agent_*` calls, `whiteboard` calls, and tool approval requests from that cell are rejected.

Temporary resource handles have type prefixes: a `cellId` is `c_` followed by 12 lowercase hexadecimal characters, and a `processId` is `p_` followed by 12 lowercase hexadecimal characters. Copy the complete returned ID unchanged; do not shorten or interchange IDs. Use `code_exec_wait` for cells and `exec_wait` for processes. A wrong-type handle returns `MAR_AGENT_RESOURCE_HANDLE_TYPE_MISMATCH` with the appropriate tool hint; it never redirects the operation automatically. A prefix does not prove that a resource is still available or accessible. Existing Session ownership and cleanup rules remain unchanged.

Process waits aggregate stdout/stderr until output closes after termination or the wait window ends. New logs do not end the model's wait early. Web command cards can show bounded live previews without extra model requests or consuming the final tool output. Cancellation and user follow-up messages can still end a wait early while the process keeps running.

The Web conversation displays each `code_exec` call as a command card with its original JavaScript and call output, without expanding nested tools. Live logs from nested processes appear on the outer code card. After a cell returns running, an active wait card in the same execution continues showing its progress; the final tool result replaces that temporary preview. `code_exec_wait` also uses a command card for waiting or cancellation results. A returned command card does not mean a yielded background cell has finished.

## Local SDK and CLI

`@myagentroam/agent` is an embeddable TypeScript SDK and provides the single `maragent` command. The CLI uses MAR's own model catalog under the current user's HOME. It does not read Server model settings and does not automatically discover Claude, Codex, or OpenCode configuration. A model can use a static API key or the `CODEX_AUTH_FILE` credential source. The CLI reads a Codex ChatGPT OAuth file only when the user explicitly supplies `--codex-auth-file PATH` for the current command. The path and tokens are not written to the model catalog, Session, logs, or events, and the CLI never refreshes or rewrites the file. Run `maragent --help` for execution, resume, session, and model commands.

For standalone use, install the package, then use `maragent models list` to inspect the current account's local model catalog. Consult `maragent --help` for model registration and execution options. CLI commands and Agent tools run with the account's privileges: use a dedicated account and trusted workspace, not a production directory for experiments.

The standalone CLI generates titles for new sessions by default. Disable this with the global `--no-auto-title` option, or explicitly enable it with `--auto-title`; resumed sessions are not renamed. Title requests can incur additional usage. With `--format stream-json`, `model.usage` events provide native per-request usage snapshots, separating conversation, compact and title purposes. Keep only the latest revision for each recordId, do not add it to `usage.updated`, and leave missing usage unknown. On SIGTERM, the CLI cancels the execution and title request, disposes its own session resources, and exits with 143; SIGINT cancellation exits with 130.

The standalone CLI loads the Subagent extension by default. New models are enabled for conversation, but not automatically for child Sessions. Use `maragent models edit <id> --subagent-model` to enable child use, or `--no-subagent-model` to disable it. A child model must have both conversation and subagent enabled. Check these uses with `models list`; `models add/edit` also accepts `--conversation-model` and `--no-conversation-model`.

The standalone CLI model tools use `content` and optional `effort` for `agent_start`. `agent_wait` accepts only `agentIds`, including an array for one target, and always returns an `agents` array. Positive `waitMs` values are used as supplied, without a hidden minimum; `0` reads snapshots without consuming unread updates. `agent_stop` accepts only the target `agentId`; stopping does not mark undelivered reports as read. Native SDK interfaces retain their own `prompt`, `reasoningEffort`, and wait parameters. Standalone roles, model discovery, and append/replace delivery semantics are unchanged.

This minimal SDK example uses an OpenAI Responses-compatible endpoint. Set the URL, model ID, and token limits to the provider's actual capabilities, then set `MODEL_API_KEY`, `MODEL_BASE_URL`, `MODEL_ID`, `AGENT_HOME`, and `WORKSPACE`. `session.run` makes a real model request and may execute tools. Run it only in an authorized isolated environment; do not put credentials in source files or commits.

```ts
import { createAgent, SecretValue, type AgentModelConfiguration } from '@myagentroam/agent';
import { LocalAgentHost } from '@myagentroam/agent/host';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

const home = required('AGENT_HOME');
const workspace = required('WORKSPACE');
const model: AgentModelConfiguration = {
  id: 'example',
  name: 'Example',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: required('MODEL_BASE_URL'),
  apiKey: new SecretValue(required('MODEL_API_KEY')),
  modelId: required('MODEL_ID'),
  contextWindowTokens: 128000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  hostedWebSearch: false,
  titleGeneration: false,
  codeMode: false,
  enabled: true
};
const agent = await createAgent({
  mode: 'normal',
  host: new LocalAgentHost({ homeDirectory: home, workspace }),
  models: [model]
});
try {
  const session = await agent.createSession({ workspace, title: 'Example' });
  const result = await session.run({ prompt: 'Summarize this workspace.' }).result();
  console.log(result.status, result.finalAnswer);
} finally {
  await agent.dispose();
}
```

The example shows only the final result. For incremental events, iterate the execution handle returned by `session.run(...)` and await `result()` when finished. A custom Host is responsible for the capabilities and permission boundaries it declares; LocalAgentHost does not replace operating-system isolation.

Next: [Agent or Model Unavailable](runner-troubleshooting.md).

Image generation and desktop tools are supplied by Node. The standalone SDK/CLI retains general tools and custom Skills but does not include these capabilities by default; other hosts must provide their own integrations.
