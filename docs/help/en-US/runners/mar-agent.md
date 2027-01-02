---
title: Configure and Use MAR Agent
lastUpdated: 2027-01-02
---

# Configure and Use MAR Agent

MAR Agent is built into Node and does not require an external Agent CLI. Every user can add and manage personal models under **Admin → MAR Agent Models**; authorized administrators manage and grant organization models. Users with access to an available conversation model can select **MAR Agent** for a new session.

See [Upgrade MyAgentRoam](../deployment/upgrade.md) for coordinated version changes and older Node upgrade restrictions.

## Choose and manage network proxies

In an API-key model, OAuth credential, or connector that supports SOCKS5, select **Use a network proxy** to reuse a saved address. Select **Custom SOCKS5 URL** and enter a valid address for this configuration, or **No proxy** to remove an optional proxy. Subscription models inherit the credential’s choice.

Custom URLs are hidden by default. A URL may contain a username and password, so stop sharing your screen before selecting the eye icon to reveal it. Select the icon again to hide it. You can also reveal the URL in OAuth credential details, where it is read-only. Editing or signing in again reloads the saved configuration. Switching proxy modes keeps your entries in the current form. Saving applies only the selected mode, and closing the form discards unsaved changes.

1. Go to **Admin → Network proxies**, select **Add proxy**, and enter a name and SOCKS5 URL. The eye icon can reveal only the URL you enter now. Only you can select your personal proxies directly. Enterprise administrators can select an organization they manage and grant access to users or organizations after saving. Access to a model or connector does not let users select its proxy separately.
2. Use only trusted nodes and scripts: they can read the full URL, including the password. The management page never displays a saved proxy resource’s URL. Leave it blank when editing to keep it, or enter a replacement. Select **Test** to check whether the server can reach the test destination through the proxy. A successful result does not guarantee that the execution node can reach the proxy.
3. Return to the configuration form, choose the owner, select an available proxy by name, and save. Address changes apply the next time settings or credentials are retrieved. Tasks already running are not stopped.

For an organization configuration, select your own personal proxy or an organization proxy available to that organization. [Grant model access](#configure-model-access) or [grant connector access](#connector-configuration-and-image-generation). **No separate proxy grant is needed.** API-key models and connectors use their own proxy settings. Subscription models and ImageGen with Codex OAuth use the credential’s proxy.

Grant proxy access to members or their organization only if they need to select the proxy themselves. Check affected personal configurations before revoking that access. If a shared configuration reports a proxy permission error, check whether the proxy and its owner are active and whether the required organization grants are still valid.

Click the proxy row or focus its name and press Enter to see its details and the configurations that use it. Check the impact before deleting the proxy. Deletion is permanent. Affected configurations show the deleted proxy, and creating another with the same name does not reconnect them. If a proxy is disabled, deleted, or inaccessible, ask an administrator to restore access or re-enable it, or select a replacement in each affected configuration. Requests never switch to a direct connection automatically.

## Configure models

API-key models using OpenAI Responses or Anthropic Messages can configure an independent **SOCKS5 proxy** using `socks5://[username:password@]host:port`. URL-encode special characters in credentials. Editing fetches a saved custom URL on demand; leaving it unchanged preserves it, selecting **No proxy** and saving removes it, and duplicated models inherit an editable copy. The execution Node connects to the proxy: `localhost` means that Node, not your browser or Server. Proxy failures never fall back to a direct connection. This setting applies to Responses HTTP/1.1, HTTP/2 and WebSocket, and to Anthropic requests. The Node must advertise model SOCKS5 support; upgrade it otherwise. Subscription models always use their OAuth credential’s proxy, without a model-level override. The complete custom URL is fetched only for authorized editing and never enters model lists, logs or session records; do not share screenshots containing proxy passwords. Auxiliary tasks use the proxy of their selected model. Tools such as Web Fetch do not inherit model proxies.

Choose **Off** or **Automatic** in the model’s **Context GC** field. The default is Off. Off disables routine reclamation but not automatic Compact or media reclamation at the hard limit. In Automatic mode, the next request after a successful `thought` or a normally completed turn can check for eligible reclamation. After upgrading, the former GC with thought setting becomes Automatic. Existing Automatic and Off settings are retained. Both settings require a Node that supports per-model Context GC controls. Changes apply to subsequent executions.

**Pruned records cannot be restored.** Workspace sessions are not pruned automatically. Once the session and its queue are idle, enter `/prune` without arguments and confirm. If the history log exceeds 20 MiB, the node removes older records at a completed compaction (Compact) boundary, aiming to keep about 10 MiB. Only history resources no longer referenced by the remaining records are removed. Workspace files are unaffected. The result shows the log sizes and resource count, or explains why nothing changed if the log was within the limit or no suitable boundary existed. [Hosted conversations](../workbench/hosted-conversations.md) check automatically.

Regardless of the Context GC setting, MAR Agent can use `thought` when a conclusion is worth reusing. Reasoning shows a short title. Tool events include the note, and in Code Mode the command card shows the submitted code, including any notes written in it. Keep secrets out of notes. Compact does not require a Thought.

**Use resource URLs** requires both the global setting and the model option: the global setting defaults on and each model defaults off. Changes apply to the next execution. This currently applies to images. When enabled, images use fixed signed URLs valid for 24 hours without renewal and are not subject to image-watermark GC. Otherwise, recent attachments and tool images stay visible across requests in a bounded inline window. In Automatic mode, inline images and text share GC checkpoints. During a GC check, historical encoded image payload above 7 MiB can be reclaimed oldest first down to at most 5 MiB, protecting the latest two successful model rollouts. Text GC can also reclaim mature images above 5 MiB. A request can contain at most 15 MiB of encoded inline image payload. Both Off and Automatic can reclaim protected historical images to meet this limit without discarding fresh images. A request that still exceeds the limit is not sent. Eviction does not delete attachment or image files. Image attachments remain files with usable paths; the model can reopen an image by attachment path or a `resourceId` owned by the current session. Release notices retain the corresponding resource ID. The tool always reports image dimensions and returns at most 3 MiB per image. Larger images can be explicitly resized with `resize` or inspected locally with `region`; transformation source files can be up to 20 MiB. The image budget excludes text and tool definitions, so it is not a limit on the whole request body. Both modes share independent resource storage, and disabling URLs does not disable vision. Older image-history formats are no longer restored as visual input; their text and attachment files remain. The Node must advertise resource-input support.

Each model is an independent connection. The form offers **Codex**, **ChatGPT plan authorization**, **X subscription OAuth (experimental)**, **OpenAI Responses**, and **Anthropic Messages** as connection types. For Codex, select an existing Codex credential. Enter or edit the model ID directly: there is no catalog picker, and the ID need not appear in the credential's live model catalog. Changing credentials preserves the entered model ID; the display name remains editable. The live catalog is loaded only when you explicitly choose **Load model catalog** for bulk import. Codex uses its fixed service endpoint. OpenAI Responses and Anthropic Messages use an explicit Base URL and inline API key. A new model starts with `256000` context tokens and `32000` maximum output tokens; switching connection types preserves compatible fields, including the model ID, token limits, capabilities, reasoning efforts, and model purposes. Switching between OpenAI Responses and Anthropic Messages keeps the inline API key and custom Base URL; only default addresses change with the protocol. A temporary switch to OAuth and back also preserves the entered key and custom address. OAuth uses fixed endpoints, and an incompatible OAuth type requires selecting another credential. Editing retains saved values; existing keys are not returned to the browser, and leaving the key blank keeps the saved key. Catalog imports preserve limits explicitly supplied upstream. A missing context limit is prefilled with `256000` and can be edited before import; a missing maximum output limit defaults to `32000` (reduced to stay strictly below smaller context windows). Image input, session title generation, Code Mode, Hosted Web Search, Responses continuation, selectable reasoning efforts, and the default reasoning effort are maintained on the model form; transport selection is available for every Responses connection type. When a regular Workspace session or conversation needs a generated title, MAR Agent uses the first enabled available model with **Session title generation** selected, following model order; if none is selected, it falls back to the conversation's current model. The default reasoning effort is always required. Even when no reasoning choices are exposed to users, MAR Agent uses that default internally. For Grok models without configured reasoning choices, unsupported reasoning parameters are omitted on the wire.

Select **Duplicate** in a manageable model’s actions to open a prefilled creation form with a copy suffix in its default name. You can change configuration, credentials, and ownership before selecting **Save**; cancelling creates nothing. Unless replaced, the inline key or compatible OAuth reference is reused securely by the Server without returning secrets to the browser. The new model has an independent configuration ID and is appended to the list; access grants and test results are not copied. Duplication requires management permission on the source, and the new ownership and credential scope are checked again when saving.

Responses models, including inline API keys, can select WebSocket, HTTP/2, or HTTP/1.1 (X subscription supports WebSocket and HTTP/1.1). A failed selected transport does not silently switch protocols. HTTP and WebSocket both allow server-side continuation; switching transport preserves the checkbox. Only HTTP requests with continuation enabled send `store:true`. HTTP with continuation disabled and all WebSocket requests send `store:false`; there is no separate storage setting. With HTTP continuation enabled, the initial request and full-history replays after an invalid reference also ask the upstream to retain responses; consult its retention policy. Enable continuation only when the upstream supports it. A missing or expired response reference triggers one full-history replay within the request attempt budget, provided no semantic output has been committed; authentication, rate limits and unrelated errors are not treated as expired references. Adapter restarts and changed core prompts also replay full history. HTTP continuation requires a Node advertising the corresponding capability. Anthropic Messages prompt caching is managed automatically without this setting.

Enterprise administrators can choose **Personal** or **Organization** when adding a model. Create an organization-owned model and then use its authorization action to share it with users, organizations, or the enterprise. Personal models have no authorization action. Editing an existing model shows its ownership without changing it; recreate or import it with organization ownership when sharing is needed. The model list shows the complete manageable set without pagination. Editing, testing, refreshing, and deleting reload the complete current result.

MAR Agent does not impose a cumulative token budget or model-round limit on a run, or force finalization based on cumulative usage. Long tasks can continue after Context GC or Compact; context-window checks, cancellation and model-request timeouts still apply. Provider plan, account and request limits are unaffected.

In both Work and Chat, the segment heading and its [Info details](../workbench/conversation.md) show the latest available Latency and average output TPS. Latency updates after the first valid semantic model response. TPS is an end-to-end estimate: the provider's final output token count divided by the elapsed time from starting the model request to receiving its completion. Positive durations under one second are counted as one second. The token count can include hidden reasoning and tool-call arguments. The elapsed time includes the wait for the first response, network time, and hosted tools run within the request, but excludes client tools run outside it. This is not the model's raw generation speed. If final usage or valid timing is missing, or the request is cancelled, no new TPS is published and the previous valid value stays within the same Run.

Open **Settings → My model order**. Start editing, drag models or use the arrows, then save the order. Models with the same name appear separately, labeled with “Personal” or the owning organization. An organization path, upstream model ID, or short identifier distinguishes any remaining matches. When asking the Agent to choose a model for a subtask, use the full name shown, for example, “Use Atlas (Engineering) for the review.” When only one match remains, refreshing restores its original name. If the result is unclear, refresh and check the list before trying again. This does not affect other users, the default model order, session title generation, or template candidates. Newly available models that the user has not arranged remain after the saved personal order in the default order. Use the **Models** tab to set the default order for models you manage. It lists a model’s name, connection type, model ID, availability, access, and test status. The list omits credentials and Responses transport; Codex transport remains available in the model editor. Removing a model does not require disabling it first and is not blocked because the model is currently in use. A model request that has already started may finish naturally, while later attempts to use the removed model fail because it no longer exists. Model capability columns are for display only. Select **Adjust order**, drag the handle at the start of each row, then select **Save order** to persist the complete order and leave sorting mode. **Cancel** restores the order from before editing.

After saving, select **Test** and choose an online Node whose version, runtime-credential capability, and transport support match the model. The Node performs a real minimal request without creating a Workspace Session or Run. The test dialog stays open after success or failure and shows the result, code, HTTP status, message, Server request ID, and—when the Node provides upstream details—the upstream request ID, content type, `Retry-After`, and response body as selectable plain text. The bounded body may include a truncation notice; HTML is never rendered. Starting another test or changing the model or Node clears the previous result. A failed test still shows the normal error notification, while the diagnostic details remain in the dialog. Lists and test results never reveal API keys or OAuth tokens. Leaving an existing inline key or Codex credential selection blank while editing preserves it. Managing a model and managing its linked Codex credential require separate permissions.

For Codex (legacy) and ChatGPT models, **Speed** offers **Default / Fast / Ultrafast**. The standard Responses `service_tier` parameter is saved with the model and applies to HTTP and WebSocket requests. Existing Fast settings become Fast; other existing models and new imports start with Default. Availability and usage or charges depend on the upstream model and account; unsupported options are not silently downgraded. The standalone CLI retains `--fast-mode` and `--no-fast-mode` as compatibility options.

### Analyze recordings and videos

[Upgrade the Node](../deployment/upgrade.md) first. When adding or editing a model, select only inputs the service supports. Save the changes for the next run.

- **Watch the visuals:** Select **Image** and **Video**. The Node samples frames locally and sends timestamped images to the model. This works with OpenAI Responses and Anthropic Messages. Sampling can miss brief changes.
- **Listen to audio:** For an OpenAI Responses model that accepts audio, select **Audio** to analyze recordings. With **Video** also enabled, the Agent can request the soundtrack alone or together with frames. Leave Audio off for visual analysis alone.
- **Use native video:** Select **Video**, then **Use OpenAI native video tools** only if the service supports those tools. Image is not required in this mode. Existing Responses configurations with video enabled keep native mode. To switch to local sampling, clear the native option and select Image.

In the standalone CLI, run `maragent models edit <id> --image --video --no-responses-native-video` for local sampling, replacing `<id>` with the model configuration ID. Use `--video --responses-native-video` for native tools. Toggle audio with `--audio` or `--no-audio`, and turn off video with `--no-video`.

Before sending, check that you can share the content with the model service. The model initially sees only file references for audio and video attachments. It receives media only after the Agent is allowed to use `audio_read`, `view_video` (local), or `video_read` (native). A recording may be sent in full. The Node extracts frames, audio, or a spectrogram on demand without uploading the original video to the model. Sampled frames and audio use lossy compression, not image resource URLs. Repeated reads increase traffic and usage.

With local sampling, the Agent can use `view_video` to send the model an image of the soundtrack’s waveform and spectrogram even when **Audio** is off. For example: “Check the full spectrogram, then compare it with the frames from 16 to 20 seconds. Do the beeps line up with the button presses?” Times are relative to the start of the video. If the beeps blend together, ask for a shorter interval. If the video has no audio track, only frames are available.

Attach a short recording or video, or place a large file in an authorized workspace and give the Agent its path. For example: “Check one frame every two seconds to locate the error, then zoom in on the three seconds before and after it.” If a limit is reached, request a shorter interval or a lower frame rate. Keep the source file so you can ask the Agent to revisit an older interval after it leaves the context.

FFmpeg is installed automatically with the node. If the decoder cannot start, ask the node administrator to check that the installation is complete and the node can run the executable. If the service rejects media requests, switch to a compatible connection or turn off the corresponding option before retrying.

## What if the session stops showing new replies?

If the session is still running, check whether a tool is working or an action needs your approval. While you wait for a model reply, MAR Agent automatically retries temporary connection failures, service overloads, and some interrupted responses. You don’t need to send the same message again. Each model request gets up to 5 attempts, including the first request.

- **No new content generated for 3 consecutive minutes:** MAR Agent cancels the request and retries if any attempts remain.
- **5 minutes of waiting without visible progress:** MAR Agent disconnects even if the model is still reasoning internally. A new reply, reasoning summary, or tool call counts as visible progress. If attempts remain and this step hasn’t already retried because of whitespace or lack of visible progress, MAR Agent keeps the completed context, reconnects, and retries once with a fresh 5-minute window. It stops if this timeout recurs in the same step or no attempts remain.
- **The model keeps sending whitespace to `run_code`:** If the model sends only whitespace in large amounts for at least a minute, MAR Agent interrupts the request without running the unfinished code. Repeated stalls get up to 3 attempts, including the first request. If the third attempt stalls the same way, MAR Agent reports a whitespace timeout without waiting the full 5 minutes.

Ordinary reconnects and blank output don’t restart the 5-minute timer. Time spent running local tools or waiting for your approval doesn’t count. A request that keeps making visible progress won’t stop just because it takes more than 5 minutes overall.

For Responses models, retries resend the current full context without reusing the previous server-side continuation. WebSocket retries open a new connection in the same session and run. When all attempts fail, the error shows the attempt and retry counts and the final cause. The next model request after a tool returns a result or you start a new run starts at attempt 1.

**If the session stops with `MAR_AGENT_MODEL_TIMEOUT`**, check whether the last action already took effect, especially after a file write or an external job submission. Then ask the Agent to resume the unfinished work in the same session. If timeouts recur, give your administrator the session ID, time of failure, and error code. Each minute spent waiting without visible progress generates a diagnostic record without message content. You don’t need to share conversation text or API keys.

## Conversation and auxiliary models

**Conversation model** is checked by default in the model form. Only enabled models with this option checked appear in work-mode and hosted-conversation Composers, Subagent choices, and template main-model choices. Uncheck it to reserve a model for dedicated Compact, session title generation, and prompt prediction. Configure each auxiliary use separately; model and credential permissions still apply. Conversation models can also serve these auxiliary uses. The enabled and session-title switches remain independent.

Models for MAR Agent child sessions must also have **Supports Subagent** enabled. A child session's model selector shows only currently available models enabled for both uses; the list is empty when none qualify. This switch does not restrict the main session's model choices.

Existing models retain conversation use, and new or catalog-imported models enable it by default. Changes do not interrupt executions already in progress. Later sends, continuations, or explicit selections using a model that no longer permits conversation use are rejected; select an available conversation model to continue. Conversation history is preserved.

## Prompt Tab model

Configure the prediction switch, model, and reasoning effort separately from Compact under **Admin → MAR Agent Models → Advanced → Prompt Tab**. Prediction is enabled by default but has no model selected; users still need access to the model. Users can turn it off under **Settings → Appearance**. A browser with no saved preference defaults to on. Prediction is available only in Work mode. See [Prompt Tab](../workbench/composer.md#prompt-tab) for steps and data scope. The prediction bar stays hidden if you lack model access or the credential is unavailable. Restoring access does not change your personal preference.

## Dedicated Compact model

System administrators configure the enable switch, an existing model, and reasoning effort under **Admin → MAR Agent Models → Advanced → Compact**. The setting applies system-wide; it is not on the System Configuration page. Enterprise selection prioritizes root-organization models. It is disabled by default, leaving the current conversation model responsible for compaction. Saved changes apply to subsequent runs, not an active execution.

Also enable **Unified Compact** in the current execution model’s form to use the system-wide dedicated model. This option defaults off: new, imported, and existing models without the setting keep their original model compaction. Child sessions use their own execution model’s option, not the parent’s. The dedicated summary model itself does not need this option enabled. Changes apply to subsequent executions. Older Nodes without support conservatively keep original model compaction.

If the Compact panel reports an invalid saved configuration after an upgrade, it does not load or migrate the old settings. A system administrator with write access can select a model and effort, then save a new configuration, or save with the dedicated model disabled. Until then, sessions use their current model for compaction.

The dedicated Compact model creates a summary for later continuation; it does not replace the conversation model or run tools. Users still need access to the model and its credentials. If the model is unavailable, the input exceeds its limits, or generation fails, MAR Agent compacts with the current conversation model instead. Cancellation or reaching the compaction deadline does not trigger fallback. The summary is not shown as a regular chat message.

MAR Agent compacts older conversation content when needed, aiming to retain recent messages and tool results. Preparing a summary does not interrupt current work; when context space is low, it compacts before the next model request.

You do not need to wait until the context is nearly full. In a regular Workspace, wait until the Session is idle, the Node is ready, and **Compact** is available. Select the [context indicator](../workbench/context-and-plan.md) at the bottom of the Session and confirm. Specifying a custom focus through the SDK generates a new summary. The Workbench dialog has no field for this option.

During compaction, the conversation shows “Compacting context”; after it completes, it shows “Context compacted” without revealing the summary. Compact uses model tokens. Context usage updates after a later request returns.

## ChatGPT plan authorization

The **OAuth credentials** tab lists **Codex (legacy)**, **ChatGPT plan authorization**, and **X subscription** in one table. To add a ChatGPT credential, select **ChatGPT plan authorization** and an online Node on the computer running your browser. The Node must support local sign-in. Open its local sign-in link and complete authorization on OpenAI's page. A remote Node cannot receive this browser's loopback callback; cancel and select the local Node instead.

The local Node is only a temporary sign-in provider. Server stores the credential and owns token refresh. Other authorized remote Nodes can share it without signing in themselves. The console creates ChatGPT subscription credentials only for your personal account. Reauthorization also needs a local Node and reuses the issued client ID. Cancellation or failure leaves the existing credential intact.

Models use the fixed public OpenAI Responses endpoint, not the legacy Codex backend. HTTP/1.1, HTTP/2, and WebSocket are supported. HTTP and WebSocket can use `previous_response_id` for incremental user and tool turns; WebSocket additionally requires one healthy connection. Reconnects or adapter rebuilds replay the necessary full history. Image generation with this credential is not supported. An optional SOCKS5 proxy applies to Node sign-in, Server refresh and catalog requests, and inference on execution Nodes.

A successful identity sign-in without plan-use permission is retained as **Unauthorized**. It cannot load models or run inference: sign in again and grant plan usage. This is not token expiry and never switches automatically to API-key billing. Legacy Codex private usage queries are unavailable for the new type. Its account identifier comes from verified identity; provide missing context-window limits when importing models. Tokens are never returned to the management page.

Select **Manage usage** in a ChatGPT credential's **Details** to open [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage) in a new tab, review plan or app limits, and adjust available settings. Make sure ChatGPT is signed in to the account associated with that credential. For `subscription_sharing_usage_limit_exceeded`, the chat error message explains the usage limit and asks you to open `https://chatgpt.com/settings/usage` in plain text, without an additional button or interactive link. Other HTTP 429 errors are not treated as exhausted plan usage.

## X subscription OAuth (experimental)

Under **OAuth credentials**, choose **Add OAuth credential**, select **X subscription OAuth (experimental)**, and enter a name and an optional proxy. Open the displayed xAI authorization page and enter the device code; no local Node is required. Check the authorization page and selected account before approving. The shared public OAuth client may appear as Grok Build. Inference access depends on upstream account and subscription eligibility; neither a payment amount nor a successful sign-in guarantees model access.

Use `socks5://[username:password@]host:port`, URL-encoding special characters. The same proxy applies to Server device authorization, token exchange, identity, refresh, catalog, usage and revocation requests, and to model requests from the execution Node. Proxy failures never fall back to a direct connection. Both Server and the execution Node must reach the proxy; `127.0.0.1` on a remote Node is not the Server's localhost. The browser authorization page uses the browser's own network, not this proxy. You can edit or clear the proxy later and select the eye icon in credential details to see the full URL; do not share screenshots containing proxy passwords.

After signing in, load and import the catalog, or create a Grok model, select the credential and enter a model ID. Inference uses `https://cli-chat-proxy.grok.com/v1` with a choice of WebSocket or HTTP/1.1 SSE; new models and catalog imports default to HTTP/1.1 SSE. Responses continuation is off by default, so both transports send full history. You can manually enable `previous_response_id` with either transport. Support depends on the upstream and account; enabling the setting is not a compatibility guarantee. Transport and continuation support on the subscription proxy are not guaranteed. A missing reference falls back once to full history; other failures retain diagnostic details. Speed tiers, HTTP/2 and image generation are unavailable for this connection. Models still use the X subscription OAuth credential, not a developer API key; catalog, identity and usage queries remain on the subscription proxy. Upgrading Server moves subscription models mistakenly configured with the developer API URL back to the subscription proxy while preserving other settings and clearing old model test results. Hosted Web Search can be toggled on the model form; new models and catalog imports enable it by default. Existing models keep their saved value; edit, enable the checkbox and save to turn it on. Re-importing creates independent models rather than modifying existing ones. The execution Node must advertise support for the new Responses parameter capabilities; otherwise upgrade Node.

Choose **Query usage** in credential details to manually load the current used/remaining percentage, weekly/monthly period, reset and query times, and the separate additional USD balance. Missing values display as a dash, not zero or unlimited. MAR does not estimate remaining tokens or display nonexistent token totals. A failed usage query does not imply inference is unavailable. Usage is not polled automatically and is cleared when details close. Upstream accounts may have additional paid balances; MAR does not top up or change billing settings and does not guarantee that subscription calls never incur extra charges.

Server stores and refreshes tokens; the execution Node receives only short-lived access credentials. Sign in again when authorization expires. Deleting an unreferenced credential attempts to revoke its upstream refresh token and reports revocation failure. This integration depends on a changeable subscription proxy protocol and is not recommended for production tasks requiring a stable SLA.

## Configure Codex credentials and the model catalog

All OAuth credentials share a limit of 256 entries and 4 MiB in total. If either limit is reached, remove unused credentials before authorizing again. An enterprise administrator can select **Remove orphaned credentials** under **OAuth credentials** when an owner no longer exists. Resolve references from models and connectors first, including disabled ones. Suspended accounts still own their credentials. Removal only clears local records; revoke access separately at the provider.

Under **Admin → MAR Agent Models**, all users can manage their own personal models on the **Models** tab. The **OAuth credentials** tab shows the credentials they may manage. The console creates subscription credentials only as personal credentials for the signed-in user, including administrators. Only the owner can view and manage a personal credential. Select **Add OAuth credential** and choose **Codex (legacy)**, enter a name and an optional SOCKS5 proxy, then start device sign-in. This proxy applies only to Codex OAuth requests, model-catalog requests, and Codex model requests that reference this credential. The system polls automatically at the Server-provided interval, and you can select **Refresh sign-in status** while waiting to query immediately. A credential is stored only after sign-in, token exchange, and account validation all succeed. Cancelled, failed, or expired attempts create no credential.

**Before upgrading:** Back up the database and check which configurations rely on organization subscription credentials. The upgrade transfers these credentials to the built-in `admin` account as personal credentials. A numeric suffix distinguishes duplicate names. Existing personal credentials are unchanged. Organization administrators can no longer manage those credentials through their role. Model and connector grants stay unchanged. If a configuration stops working, ask `admin` to check its credential and proxy permissions and replace the binding if needed.

The credential list and Details show the current access token expiry and the earliest refresh time supplied by ChatGPT. An unknown earliest refresh time appears as a dash; neither timestamp is the refresh token expiry. While refresh authorization remains valid, Server renews near-expiry tokens automatically. Nodes also renew access tokens and runtime tickets during long tasks without waiting for another model call, with bounded retries after temporary failures or unchanged near-expiry tokens. Persistent disconnection or invalid credentials still require recovery or sign-in. Manual refresh can request renewal before that time; the upstream response decides whether renewal succeeds. Automatic renewal still respects the earliest refresh time. Actual renewal immediately updates the list and open Details with the new expiry, earliest refresh and last-refresh time. The action column provides **Details**, **Edit**, **Test**, and **Remove**. Use **Edit** to change the name or SOCKS5 proxy. Editing or signing in again preserves the original ownership. Details fetches that credential separately, shows the selected proxy’s name or status, or a masked URL for a custom SOCKS5 proxy, and provides refresh, sign-in-again, query-usage, and model-catalog actions. **Query usage** displays lifetime tokens, usage on the previous Los Angeles day, the total for seven consecutive calendar days, the current used percentage and reset time for each quota window, and the query time. The previous day’s date and UTC offset appear in smaller text below its usage value. If no bucket exists for yesterday, that date still appears while usage shows a dash; an older bucket is never substituted. A bucket for the current Los Angeles day remains excluded from the seven-day total. Statistical days roll over in `America/Los_Angeles`: `UTC-07:00` during daylight saving time (15:00 in UTC+8) and `UTC-08:00` during standard time (16:00 in UTC+8). The system does not poll usage automatically, and closing Details discards both the complete proxy string and the usage result. A credential referenced by a model cannot be removed until that reference is changed or removed. The page never displays custom metadata, imported-model counts, access tokens, refresh tokens, ID tokens, the raw upstream usage response, or a FedRAMP flag.

Select **Load model catalog** to read the live Codex catalog visible to that credential. Each row shows the reasoning efforts supported by this system, including `ultra`, the catalog-provided or normalized default effort, and any genuinely unknown upstream efforts. Select the models to import and provide a context window only when the catalog omits it; a missing maximum-output value does not create an input field. The catalog has no availability switch, and imported models are enabled with the catalog default. Configure transport and Responses continuation later in the model view. Every Codex or ChatGPT catalog import creates a new independent model, even for the same credential, upstream model ID, display name, and ownership. Existing models and grants remain unchanged; new models use the import defaults and do not inherit existing settings or grants. If the live catalog changes, the page asks you to review the refreshed catalog before retrying.

## Configure model access

Only the owner can see a personal model. It cannot be shared, and even system administrators cannot manage another user’s personal model. To share a model, create an organization model. Check the **Access** column under **Models**:

- Granting access to the **Entire enterprise** makes the model public.
- Without an entire-enterprise grant, access can be granted separately to users or organizations and the model remains restricted.
- New organization models are **Restricted** by default. Permission to manage a model does not grant permission to use it.

**Before granting access**, check whose quota the model uses and which Nodes can run it. Requests consume the linked account’s quota and send runtime credentials to the executing Node. Grant access only to users running trusted Nodes.

Administrators with permission to manage grants can select **Grant** on an organization model to view, add, or revoke access. Model access does not include permission to manage credentials.

A new Session lists only enabled conversation models you can use. Subagents additionally require a model with **Supports Subagent** enabled.

Disabling a model rejects subsequent new sessions, messages, and session commands. If access is revoked, the model is rebound or unbound, or the credential becomes unavailable, existing tickets can no longer retrieve runtime credentials. Work already accepted by Node and no longer requiring credential resolution is not forcibly terminated. When an existing MAR Agent conversation is opened and its saved model is no longer in the current catalog, Web automatically saves the first available model and switches the reasoning effort to that model's default. If the catalog is empty, Web does not switch to another Agent. A model can be deleted directly without disabling it or waiting for active tasks. Executions that already obtained the configuration can continue, while later model resolution fails as not found.

## Sessions and permissions

When the next step is clear, MAR Agent can start work right away. During longer tasks, it shares progress, findings, changes of direction, or blockers when useful to you. These updates appear in the conversation, not after every command or at fixed intervals. To redirect ongoing work, see [sending and steering messages](../workbench/composer.md).

Nodes offer **Auto** and **Full access**. New ordinary work sessions default to Auto; existing sessions retain their saved setting. Entering Goal mode never upgrades MAR Auto to Full access. The standalone SDK/CLI still defaults to Full access, and conversations keep their existing isolation and permission policy.

Auto uses the current model's judgment. Routine work proceeds, as does work whose target, scope, and material effects the user has explicitly authorized. Sensitivity alone is not a reason to ask again. Ask only when a material authorization question remains; deny is reserved for an effective prohibition or extreme danger whose impact cannot reasonably be bounded. Authorization carries across tools, retries, turns, and delegation. Reassess only if the scope or effects materially change or the user withdraws authorization.

Tools discovered through search remain subject to the same permission policy as other tools.

For Code Mode, the model is guided to declare ask/deny for the whole outer `run_code` call. A nested deny skips only that tool and returns `error: MAR_AGENT_PERMISSION_DENIED` with a short `message` in the result data. It does not throw a JavaScript exception or end the cell; check the result before dependent steps. The denied tool is still recorded as failed. Other errors keep their existing behavior.

When confirmation is needed, the workbench shows an approval card with the reason, command or code, working directory, and expiry. The action runs only after you allow it; each request is approved separately. A request expires without running after 10 minutes, and expiry is not treated as user rejection. Rejection, expiry, or model denial fails only that call; it is not automatically retried or routed around. Cancelled, decided, and expired requests cannot run. Goal mode and schedules retain their existing Node policies. Standalone SDK/CLI environments without online approval stop when confirmation is needed; later instructions do not replay the old call.

An accepted [Steer message](../workbench/composer.md) withdraws foreground calls still awaiting approval. The original card shows **Withdrawn**, the old call does not run, and the same turn continues with the new message once the tool batch settles. Queued messages do not withdraw approvals, and earlier Allow or Reject decisions are unchanged.

**Auto is neither an operating-system sandbox nor an independent safety reviewer.** Full access does not make Auto's permission judgment. Both modes retain Node path and resource limits and use the actual permissions of the Node service account. Use a dedicated low-privilege account and restrict its Workspace and host access.

**Check for sensitive information before sending messages in a regular Workspace on an organization-shared Node.** In Enterprise Edition, the Server can retain accepted user messages, including the first message and follow-ups, in the [audit log](../administration/audit.md). Authorized administrators can read the text in individual event details. This does not apply to personal Nodes or conversations. The audit log does not store Agent replies.

In regular Workspaces, native Session history is stored under `~/.mar/agent/sessions/` for the Node service account. MAR Agent supports planning, Compact, questions, MCP, images, and subagents. Each child Agent has its own conversation and history. The default list shows only your root conversations. Collaboration supports a root, child, and grandchild, but not a fourth level.

The Agent can load Skills configured for a Workspace or user when needed; you usually do not need to name a Skill in a prompt. For duplicate names, Workspace Skills take precedence over user Skills, followed by built-ins. Skills provide guidance but cannot change tool permissions or Node access limits.

### Command environment

If a program works in your own terminal but not for the Agent, check the startup files of the **Node service account**. Bash reads the first available file in this order: `~/.bash_profile`, `~/.bash_login`, `~/.profile`. When `BASH_ENV` is unset or empty, it also loads `~/.bashrc` if readable. PowerShell loads its own startup configuration by default.

`run_command` uses the Node service account's login configuration by default (Bash or PowerShell startup files), reloading it for each command. This is not the browser user's configuration; conversations see only configuration available inside their isolated environment.

To skip startup configuration, ask the Agent to use `run_command({ command: "…", login: false })`. If a command cannot find a program, check that it is on the Node service account's `PATH`. Environment changes made by one command do not update Node or later commands.

### Advanced subagent control

MAR Agent can collaborate through `agent_start`, `agent_send`, `agent_wait`, `agent_stop`, `agent_list`, and `agent_view`. Each child uses its own Session; a collaboration tree supports a root, child, and grandchild. A child also requires a model enabled for both conversation and Subagent use. Other Agents can manage authorized sessions with [marctl](../operations/marctl.md).

`agent_start` requires a nonblank title and text task. It returns an `agentId` immediately without waiting for completion. It creates a child by default; `relation: "peer"` creates an independent Session that does not report back automatically, so use its returned ID to send a message or wait. `agent_send` can send a message, update a persistent `goal`, or decide a pending approval for an authorized session. Messages use `STEER` by default to redirect current work, or `QUEUE` to defer input. Queued messages wait for current and earlier work; an active Goal must also finish first. Acceptance does not mean the message has been processed.

`agent_wait` defaults to a 30-second wait for direct children. To wait for 1–8 distinct authorized targets, pass an `agentIds` array and choose `mode: "any" | "all"` and `waitFor: "completion" | "message"`. The result includes `agents`, `waitOutcome`, and `pendingAgentIds`. Use an array even for one target, such as `agentIds: ['id']`; `agentId` is no longer accepted. `waitMs: 0` returns status only, without reading unread messages. A timeout or cancelled wait does not stop target tasks.

```js
agent_wait({
  agentIds: ['a', 'b'], // Replace with IDs returned by agent_start.
  mode: 'all',
  waitFor: 'completion',
  waitMs: 300000
});
```

Failed, cancelled, or interrupted executions are terminal results, not successes. An idle target with nothing to wait for returns `AGENT_IDLE`; an untargeted wait with no children returns `AGENT_WAIT_NO_TARGETS`; a missing target returns `SESSION_NOT_FOUND`. Waiting does not start an idle Session. `agent_stop` stops the target's current execution and clears its Goal. `agent_view` returns status, current Goal, and recent activity, not session history. Use `marctl agents history <session-id>` for full records.

For `agent_list`, `scope` is `tree` (the current Session's authorized collaboration tree; default) or `active` (running or sleeping sessions in the current Workspace). Use a title fragment in `query` to filter. `limit` defaults to 10 and is capped at 100. Results contain `scope`, `currentAgentId`, `sessions`, and `truncated`; pagination is not available. Reuse known IDs instead of assuming a title identifies a target. Examples:

```js
await tools.agent_list({});
await tools.agent_list({ scope: 'active', query: 'review', limit: 20 });
```

Unread child messages and new terminal results arrive before the parent's next model request, but do not wake an idle parent. Each parent-child relationship retains up to 10 unread updates; older entries may be dropped, with the omission count reported as `omittedUpdates`. Child content is information to verify, not a new user instruction or authorization.

`sleep({ durationMs })` waits from 1 to 1800000 milliseconds (up to 30 minutes), and new user input or an unread child message can end the wait early. It does not monitor external conditions or wake when a process or cell finishes; use the corresponding wait tool for existing tasks. `sleep` cannot be called inside a Code Mode cell.

Collaboration tools require authorization for the caller and target. Operations within the same Node and Workspace are not restricted by parent-child relationships, but target run, queue, model, and resource permissions still apply. Messaging a peer does not establish an automatic subscription.

<a id="collaboration-whiteboard"></a>

### Whiteboard

Every Agent keeps its own whiteboard and can explicitly follow one other board. Starting an Agent, setting a Goal, or sending a message does not create a new follow or switch an existing one.

The board identifier, `boardAgentId`, is the owning Agent's ID. Read a board in the same workspace by that ID, even when its owner is idle. Omit the ID to read your own board. Reads return the contents and up to ten recent change summaries without changing your follow or write access. Use `join` with an active board's `boardAgentId` to start or replace your follow. Use `whiteboard({ action: 'leave' })` to stop following without deleting content or affecting your own board. Use `update` with the ID of your own board or a board you actively follow.

Your own board and any board you actively follow are supplied automatically. Edits can wake sleeping subscribers but do not start idle sessions. When the board owner finishes their current work, followers stop receiving updates, but they can still read the board by ID. A follower still working in the same run can rejoin the active board or reconnect when a new message from a participant using that board takes effect. Followers do not carry old follows into a new run.

### Web search and fetch

With Hosted Web Search enabled, search is provided by the selected model service; otherwise MAR Agent uses the search service bundled with Server Compose. Web Fetch connects directly from Node to HTTP/HTTPS addresses, including intranet resources reachable from that Node. It does not use model credentials or their proxies. Untrusted HTTPS certificates are accepted by default; an administrator can set `MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS=0` in the Node service environment to verify certificates. Use this tool only with trusted network targets.

Web tools cannot use your browser's login state or cookies, click pages, sign in, run arbitrary scripts, or download files. Treat page content as untrusted external data. Each Node handles up to four pages at a time; queued requests share a 30-second deadline. If a page reference expires, reopen its URL. Conversations with network policy `NONE` do not provide Web tools; web-enabled conversations always verify HTTPS certificates.

If page fetching is unavailable, check the Node service environment using [Install and Register a Node](../deployment/node-installation.md#web-fetch-browser-preparation).

## Connector configuration and image generation

Under **Admin → Connectors**, the list shows only existing instances you can manage. Select **Add connector**, choose a built-in connector and its owner, then configure it and select **Create**. ImageGen and Media Tools each have at most one instance per personal or organization owner. Authorized administrators manage organization instances and grant connector use. For script connectors, credential handles are not a security sandbox: other commands in the same execution may also read the raw API key or proxy credentials available to the script. Use dedicated, quota-limited, rotatable credentials. Connector configuration is independent of MAR Agent text models, the OAuth credential catalog, Compact, Skill installation, and MCP configuration.

**Media Tools** edits files locally without API keys or uploads. Ask the Agent to mix music with narration, join video clips, extract a frame or add selectable or burned-in subtitles. It works in Run, Plan and conversations. For a processing error, ask the Agent to check `ffmpeg -version` and the available codecs in the same session. Either bundled or system FFmpeg works. If the command fails to start, ask the administrator to check installation and permissions.

**Speech Tools** is a separate custom connector. Upgrading does not transfer speech keys, grants or template associations from Media Tools. Transcription sends the selected audio to a remote service; synthesis sends the text and returns MP3 audio. Check the result before repeating a request.

1. Under **Add connector → Custom connector**, choose the owner and upload a trusted `speech-tools.zip`. Only enable it after checking the settings.
2. Choose the service in **Provider**. Select the transcription and synthesis models and a default voice. Enter the API key for each service you use and optionally a SOCKS5 proxy. Saving a different provider discards the previous keys and proxy. Enable the instance, check target activation and wait for synchronization.
3. Ask the Agent to list available models or voices. This reads local settings without generating audio. You can override the model or voice for one request. For timestamps, ask for word or segment timing in JSON. If the default is `gpt-transcribe`, select `whisper-1` for that request. If timing is unavailable, choose another supported model or request plain text.

For conversations, have an administrator associate the required instances separately in the [conversation template](../administration/conversation-templates.md) and publish it. Speech Tools requires network access even for lists. If an older Node only supports Run, ask an administrator to [upgrade it](../deployment/upgrade.md).

Saved API keys are never shown. Leave a key blank when editing to keep it. Only users who can manage the instance can edit its saved SOCKS5 proxy. The custom URL is hidden by default. Select the eye icon to reveal it. Leave it unchanged to keep the proxy, or select all and enter the complete replacement URL. To remove an optional proxy, select **No proxy** and save. Neither the list nor the details show keys or proxy addresses.

Switch off **Enabled** to disable the instance on all nodes and workspaces. If you switch off only **Enabled by default**, you can still enable it on individual nodes or workspaces. Enabling an instance by default does not grant access.

**ImageGen** uses either an OpenAI API key or Codex OAuth. API keys support an optional SOCKS5 proxy. For Codex OAuth, select a Codex credential you manage. An organization instance can use your personal Codex credential. Image requests consume the linked account’s quota. Grant access only to users running trusted Nodes. Changing the owner during creation clears entered secrets and the selected credential. Changing the authentication type discards values and validation state from the inactive branch. If your saved provider is no longer supported, select a new authentication method and supply its credentials.

In Node or Workspace details, set **Activation** to **Default**, **On**, or **Off**. With **Default**, a Workspace follows its Node and a Node uses the instance default. These settings do not change instance parameters or grants. Shared targets omit personal instances, but your personal image generation default can still take precedence over organization defaults. If **Effective** shows **Shadowed**, the instance is not active. You cannot use a disabled connector, one you lack access to, or one the Node has not installed yet.

For both built-in and custom connectors, the Node keeps using the previous version while an update is pending, in progress, or has failed. Publishing an update does not revoke the previous version’s access to authorized credentials. If the old version cannot handle the current settings, check **Node sync** in Node or Workspace details and retry after the update succeeds.

Run preparation resolves connectors by user authorization, target scope, and overrides. Workspace settings take precedence over node settings, then defaults. Within the highest enabled layer, a personal instance wins over an organization instance, and a child organization wins over its ancestors. If unrelated organizations still tie, the instance with the lowest organization ID wins. Other enabled instances appear as **Shadowed**. Custom connectors compete by manifest ID and never replace built-ins. An unavailable connector or failed tool call never falls back to another owner, provider, or API; other available connectors and text tasks can continue. The built-in `cr-imagegen-imagegen` Skill guides image generation and editing, which the Agent performs only when requested or explicitly authorized.

Each call generates or edits one still PNG. GIF generation and editing are not supported; previously saved GIFs remain viewable. OpenAI can request a transparent background when the selected model supports it.

<a id="custom-zips-and-user-api-keys"></a>
<a id="custom-connector-development"></a>

### Custom connector development and publishing

**Load the workflow Skill directly. Check connector details only for troubleshooting.** The Agent sees summaries of connectors and their Skills in the catalog. For example, Office has two entry points for different tasks:

- To work with a PDF, `skill_load({name:"cr-office-pdf"})` loads `skills/pdf/SKILL.md`. Its `baseDirectory` points to `skills/pdf/` inside the package. The PDF scripts are in that directory’s `scripts/` folder.
- To diagnose an environment problem, look for `[details]` next to the connector. `connector_load({name:"office"})` loads the root `SKILL.md`. Its `baseDirectory` points to the package root. Use that path, not the PDF directory, in `node "<baseDirectory>/scripts/check-env.mjs"`.

On success, both tools return only `{"success":true}`. The Agent receives the guide and its `baseDirectory` in the next model request. Loading a guide does not run scripts.

**Include a root `SKILL.md` in every new connector. You do not need a separate `skills/ops/`.** Start both the root guide and each workflow Skill with YAML frontmatter: `name` identifies the guide and `description` explains what it does and when to use it. Follow with Markdown instructions. Add `scripts/`, `references/` and `assets/` beside each guide as needed.

- For the root guide’s `name` and the argument to `connector_load`, use the source ID: the `id` in `connector.json` before upload (for example, `office`), not the assigned package or instance ID. The manifest’s `description` summarizes the whole connector.
- MAR discovers `skills/<name>/SKILL.md` automatically. Set the workflow Skill’s `name` to the directory name (for example, `pdf`). MAR adds the `cr-<source-id>-` prefix at installation. Workflow Skills in older packages without a root guide still work.

Custom connectors do not need to declare execution modes. Even if an older package lists only `RUN` in `scenes`, it also works in Plan mode and can be associated with [conversation templates](../administration/conversation-templates.md). Check the template’s network settings if a script needs settings, credentials, or external services.

Reserve the root `scripts/` directory for setup, checks and diagnostics. Keep workflow scripts in `skills/<name>/scripts/`. Document the interpreter, arguments, inputs and output location in the corresponding `SKILL.md`. Check that the interpreter is available on the target Node or in the hosted sandbox. Replace `<baseDirectory>` with the directory of the relevant guide, quote the path and keep the working directory in the Workspace.

Packaging a script neither runs it nor registers a command on `PATH`. An ordinary script needs no manifest entry. If it needs runtime settings or credentials, declare it in `connector.json` under `scripts`: `file` is always relative to the package root, `name` identifies the binding and `credentials` lists only the credential names it needs.

Keep each new connector’s root `SKILL.md` concise and self-contained. Describe what it does and how to use it. If no extra dependencies are needed, say so. Otherwise list required and optional programs, resources, runtime versions, Python and npm packages by workflow, with a short example of how to install and verify them on the execution Node. Report only confirmed missing dependencies and the operations they affect.

Synchronization never installs dependencies. In a regular workspace, the Agent may install dependencies only if you explicitly request it and existing permissions allow it. Conversations do not support installation. Contact the Node administrator about missing dependencies.

**For Node administrators:** Provision dependencies once on the execution Node. Personal workspaces use `$HOME/.mar/packages`. Put independent programs in `apps` and relative links or wrappers in `bin`. Use `python/<major.minor>` for Python modules and `npm/node_modules` for CommonJS. MAR Agent appends directories without changing your login configuration. It adds `bin`, `python/<major.minor>/bin` and `npm/node_modules/.bin` to the end of `PATH`, in that order. It appends the matching Python directory to `PYTHONPATH`, the CommonJS directory to `NODE_PATH` and `share` to `XDG_DATA_DIRS`. Use `echo "$MAR_PACKAGES_HOME"` to see the root for this run. Native ESM imports do not search `NODE_PATH`. Prefer system packages for LibreOffice, Pandoc and fonts.

Shared Python packages are defaults for tasks such as document processing. They match the Node service’s Python version, which may differ from your project’s. Projects can use venv, uv or Conda. Activating an environment may leave `PYTHONPATH` intact. For isolation, override or remove it in the project command, for example `env -u PYTHONPATH .venv/bin/python main.py` in a POSIX shell or `Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue; .\.venv\Scripts\python.exe main.py` in PowerShell.

On Linux, conversations use `/opt/mar/packages` first. Only when that entry is absent do they use `$HOME/.mar/packages` from the Node service account. The two trees are not combined. Only runs with an authorized template connector mount dependency subdirectories read-only under `/runtime/packages`, never the entire home directory. Check the mount with `echo "$MAR_PACKAGES_HOME"`.

For personal packages, use real directories without symlinks from the home directory through the package and command directories. They must be owned by the service account or root and not writable by group or others. On shared Nodes, publish reviewed dependencies under `/opt/mar/releases/<version>` and point `/opt/mar/packages` at the release. Keep the tree and its parents root-owned and non-writable by group and others. Keep the previous release until active runs finish. Never store credentials or user files in dependency directories.

In **Connectors → Add connector**, choose **Custom connector** and an owner, select a ZIP package and click **Create**. Configuration opens after installation. If the version has changed, review the current version and open **Edit** manually. Canceling leaves the instance disabled for later configuration.

New instances start with both switches off. Review the source and scripts first: scripts can access the workspace and credentials available during the run. In **Edit**, switch on **Enabled**, then choose where to use the connector:

- Switch on **Enabled by default** to let authorized targets inherit it. Personal packages are limited to your own personal nodes and workspaces.
- To limit use to selected targets, leave **Enabled by default** off and choose **On** in each node or workspace’s details.

After saving, check **Effective** and **Node sync** in the target’s details. Workspace settings take precedence over Node settings. An explicit **Off** overrides the default.

The new version keeps the same owner, settings, credentials, grants, and enabled targets. Check the source and scripts before uploading. Select **Update version** on the connector’s row, choose the new ZIP, and select **Update version** to publish. New tasks can use the release after the Node syncs it. You do not need to edit or save the instance again. If the outcome is unclear, refresh the list and check the version before retrying.

The web installer needs no user API key. To call the MAR API from another application, open **Settings → Personal API keys**, create a key and select the single **Connector management** permission to view, upload, publish updates, edit configuration and delete instances. Set an expiry or keep it valid indefinitely. Rotation immediately invalidates the previous key. After creating or rotating a key, use the copy button on the right to save it in a secret manager before closing the dialog. The key is shown only once. Revoke exposed keys immediately. Revoked keys disappear from the list. Each key can work with multiple packages you currently manage. It cannot manage keys, read runtime secrets or register a Node.

This example uses a POSIX shell, `zip` and `curl`. Save the following as `connector.json` in an empty `hello/` directory, then build the ZIP from that directory:

```json
{
  "id": "hello",
  "name": "Hello",
  "description": "Print a greeting in the workspace.",
  "version": "1.0.0",
  "configVersion": 1,
  "manifestVersion": 1,
  "runtimeApiVersion": 1
}
```

```sh
mkdir -p skills/greet/scripts
cat > SKILL.md <<'ROOT'
---
name: hello
description: Check prerequisites and troubleshoot the greeting script.
---
Use cr-hello-greet to print a greeting. Only a POSIX shell is required.
If the script is missing, check Node synchronization.
ROOT
cat > skills/greet/SKILL.md <<'WORKFLOW'
---
name: greet
description: Print a greeting.
---
Replace <baseDirectory> with this Skill's directory.
Run sh "<baseDirectory>/scripts/hello.sh" from the workspace. Expect hello.
WORKFLOW
printf '%s\n' '#!/bin/sh' 'echo hello' > skills/greet/scripts/hello.sh
zip hello.zip connector.json SKILL.md skills/greet/SKILL.md skills/greet/scripts/hello.sh
```

Review `hello.zip` before uploading. Set `MAR_SERVER` to the HTTPS server address and securely inject `MAR_USER_KEY`. Never put the key in a package, prompt or log. The first `curl` command uploads and publishes the connector. The second lists uploads. If the upload outcome is unclear, run only the list command and check the source ID and version before retrying.

```sh
base="$MAR_SERVER/api/connectors/uploads"
curl --fail -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base"
curl --fail -H "Authorization: Bearer $MAR_USER_KEY" "$base"
```

Uploads default to personal ownership. Append `?organizationId=17` to the POST URL for an organization you manage, substituting its ID. To update, increase the three-part numeric version, rebuild the ZIP and run `curl --fail -X PUT -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base/$instanceId"` using the instance ID from the receipt or list. Upload publishes immediately. Updates replace only the package, preserving settings, credentials, grants and target overrides. Incompatible configuration contracts are rejected.

With the same key, GET `/api/connectors/instances` for the revision and PATCH `/api/connectors/instances/:id` with `{"expectedRevision":1,"expectedVersion":"1.0.0","configVersion":1,"config":{},"enabled":true}` using current values. The example enables the instance only. Include `"defaultEnabled":true` in the PATCH request to enable it by default as well. Omitting the field keeps the existing setting. Omit credentials to keep them. A user API key cannot retrieve saved credentials or proxies. DELETE `/api/connectors/instances/:id` with `{"expectedRevision":1}` to remove the instance, its custom package, grants and overrides.

Both the ZIP and its expanded contents are limited to 10 MiB each, with up to 1,024 files. Keep the manifest at the root. You can include README, LICENSE, references and scripts. For compatibility with older packages, uploads require at least a root `SKILL.md` or one workflow Skill. No host entry points, tools, Codex or embedded secrets. For `credentials`, mark static secrets write-only and list the required names on the script. For proxies, use `format: "socks5-url"`, `writeOnly: true`, a `SOCKS5_URL` binding and no default. Do not reuse another write-only field’s name as a credential alias.

Use flat `configSchema.properties` or `configSchema.oneOf` with a complete form per choice, not both. In every branch, require the same public string field with a distinct nonempty `const` and use its `x-labelKey` as the picker label. Declare each model or voice list with `enum` and choose a `default` from it. Every branch must define the bound secret fields. Switching branches resets saved settings, so submit the new credentials with the selection.

The greeting script only prints `hello` and needs no handle. If you later add runtime settings, declare `"scripts": [{"name":"hello-greet","file":"skills/greet/scripts/hello.sh"}]` in the manifest. The binding name determines the handle variable: `NODE_CONNECTOR_HELLO_GREET_HANDLE`. Only enable trusted code. Other processes in the same run can use handles to read raw credentials. Send the handle as a Bearer token only to `NODE_CONNECTOR_ENDPOINT`: `GET /config` returns non-secret settings and `GET /credentials/<name>` returns one declared, bound credential. Never print handles or secrets, follow redirects or save them in the package.

## Code Mode tool orchestration

With Code Mode on, the goal of the latest code call stays above the status line until the next call or the end of that work segment. If no goal appears, follow the status line. A goal does not indicate success. Expand the command group to check each call’s status and source code. `wait <target>` means the Agent is waiting for an existing task, not running it again. Expand the reasoning row to read any public reasoning.

`run_code` takes JSON arguments, for example `{"activity":"Verify the calculation","code":"observe.text(1);"}`. `activity` is a required short description of the action, and `code` contains the JavaScript source. `apply_patch` takes the complete Patch text in `input`, including in `tools.apply_patch({ input: patchText })`; `patch` is not a supported field for new calls. When `apply_patch` is exposed as freeform, send its text directly without a JSON wrapper. Missing-field and type errors identify the required field or the expected and actual types without echoing argument values. Existing completed tool calls retain their recorded arguments during history replay and are not executed again.

All six Agent collaboration tools support direct and programmatic calls. Code Mode Only exposes them through the cell without a separate dual-exposure setting. Child agents use the Code Mode setting of their selected model.

**Code Mode** is off by default. To use it, an administrator must enable it for the model and the current execution environment must support it. The main Agent and each subagent use their selected model's setting. **Code Mode Only** is enabled by default with Code Mode: tools that support orchestration use `run_code`; direct-only tools keep their normal entry point. Turning Code Mode off restores direct calls. This changes how tools are called, not what they are authorized to do; existing grants, tool permissions, and Node restrictions still apply. Changes take effect on the next execution.

In Code Mode, start commands with `tools.run_command`; use the returned `processId` with `tools.run_command_wait` to wait for or control a process. Use a `cellId` with `run_code_wait` to wait for or cancel a cell. Do not interchange the two IDs. A new `poll` on the same process takes over an older wait; the older call returns `waitOutcome: interrupted` and `reason: superseded`, but does not stop the process.

With Code Mode on, apply patches with `tools.apply_patch({ input: patchText })` inside a cell. With Code Mode off, call `apply_patch` directly.

To pass a multiline command, script, or patch literally in `run_code`, use a heredoc wherever you would use a string expression. You can assign it to a variable, pass it to a function, or use it as an object property value as shown below. If you use `// @options:`, put it and its JSON value on the first line. This example displays the backticks and `${hint}` literally and preserves the final newline:

```text
const args = { message: <<'HDOC_TEXT'
`Image released.${hint}`
HDOC_TEXT
};
observe.text(args.message);
```

Start the closing tag (here, `HDOC_TEXT`) at the beginning of a line. Prefer a line of its own without trailing spaces. You can also continue the expression on the same line, as in `HDOC_TEXT.trim()`, or end the statement with `HDOC_TEXT;`. A standalone closing tag takes precedence within the same block, not across blocks that reuse the tag. If the text contains a line like `HDOC_TEXT;` or a line ending in `<<'HDOC_TEXT'`, choose a different tag so the text is not executed as code. If the next statement starts with `(` or `[`, put `;` before it so JavaScript does not treat it as part of the previous expression.

To reuse an older example, remove `// @heredoc` and `// @endheredoc`, change `hdoc.message =` to `const message =`, and refer to `message` directly. A heredoc does not run a command by itself. If you pass the text to `tools.run_command`, the shell still interprets it according to its own rules.

Use `state` to share data and functions between cells in a session. For example, set `state.n = 2` and `state.add = x => x + state.n`. In another cell, `observe.text(state.add(3))` displays `5`. You can edit nested objects and arrays directly, for example `state.debug = { rows: [] }` followed by `state.debug.rows.push(1)`.

**Stopping a cell does not undo completed edits.** After an error, cancellation or timeout, inspect `state.debug` before retrying a step that might have already changed files or called a service. In both workspaces and conversations, another cell in the same session can inspect or change state while the first waits for a tool. Recheck values after `await`. After an unexpected process exit, only the last saved state is available.

Assigning to the same name replaces its value, even when switching between data and functions. Data and functions share a limit of 256 entries. If a write exceeds the entry count or total size limit, the least recently used entries are removed, regardless of type. Use `Object.keys(state)` to check what remains. To remove the example entries, use `delete state.n` and `delete state.add`.

Write the heredoc inside the function to save the text with it. Variables outside the function are not saved with it. If the value is too large to save, shorten the text or pass it as an argument when calling the function. Context compaction preserves saved state and does not undo completed tool actions.

Cells support top-level `await` and `Promise.all`, but have no Node.js globals, module imports, or direct file/network APIs. Call permitted tools with `tools.NAME(input)`; each tool still applies its own authorization checks. Use `observe.result(result)` or `observe.text(value)` to select evidence for the model. For file contents, use `result.data.results[0].text`, not the line-numbered `content` display.

For images, audio, or local video samples, pass the original result to `observe.result()`, for example `observe.result(await tools.view_image({ path: 'chart.png' }))`. JavaScript receives metadata, not media bytes. To compare several intervals in one cell, call `tools.view_video` for each interval and observe the results in the order you want the model to see them. If the batch is too large, shorten the intervals or reduce the frame rate. When supported by the model, `view_video` and `audio_read` appear only in the `run_code` tool directory while Code Mode is on. With Code Mode off, you can call them directly. Native `video_read` is direct only.

Code Mode starts with the same information as a direct call. Pass the result or a caught tool error to `observe.result()` to show it unchanged, or use `observe.text(result.data.exitCode)` to show just a command’s exit code. Check `incomplete` for lost output and `fragment` for a shortened preview. The script cannot recover omitted text from `data`. For a paged file, continue at `nextOffset`.

`run_code`, `run_code_wait`, `question`, and direct-only tools cannot run inside a cell. Use `tools.tool_search` to find deferred tools; discovered tools are available from the next model request. Each cell is limited to 1 MiB of input and text output, 128 tool calls, and 120 seconds of synchronous JavaScript. Asynchronous waits do not use the JavaScript budget. Cancellation, timeout, or output limits may occur after some operations finish; failure does not roll back completed changes. Code Mode does not make writable tools read-only or replace Node and operating-system access controls.

After a background command returns a `processId`, use `run_command_wait` to retrieve output. The initial wait and subsequent polls default to 30 seconds and are capped at 600 seconds. A `yieldMs` value below 10000 ms (including 0) is treated as 10 seconds. A wait that expires or is interrupted neither stops the process nor extends its timeout. If the status is still `running`, poll again with the same ID instead of restarting the command.

Use `action: "write"` to send input. `action: "cancel"` stops a running process or clears the cached result if the process has already finished. Retrieve terminal output promptly; older uncollected results may be removed.

When starting or polling a cell, `yieldMs` defaults to 30000 ms. Set it to 0 for an immediate snapshot. For positive values, the wait window has a 10-second minimum plus 1 second for nested tools to return, capped at 600 seconds total. `cell.yield_control()` ends the current wait while the code continues; use the returned `cellId` with `run_code_wait` to check progress or results. Set `action: "cancel"` to stop the cell. Ending an execution does not automatically stop a registered cell, but Session cleanup, timeout, or Node shutdown does. A cell cannot resume after a Session restart, or make new collaboration or approval requests after its original execution ends.

Copy the full returned handle: `cellId` starts with `c_` and must be used with `run_code_wait`; `processId` starts with `p_` and must be used with `run_command_wait`. A mismatch returns `MAR_AGENT_RESOURCE_HANDLE_TYPE_MISMATCH`; it is not redirected automatically. Seeing output or a command card does not mean the background process or cell has finished, and cancelling a wait does not cancel its process.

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

The example shows only the final result. For incremental events, iterate the execution handle returned by `session.run(...)` and await `result()` when finished. Custom execution environments must implement their declared capabilities and define their own permission boundaries; `LocalAgentHost` is not an operating-system sandbox.

Next: [Agent or Model Unavailable](runner-troubleshooting.md).

Image generation and desktop tools are supplied by Node. The standalone SDK/CLI retains general tools and custom Skills but does not include these capabilities by default; other execution environments must integrate them.
