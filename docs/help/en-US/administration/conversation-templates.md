---
title: Manage Conversation Templates
lastUpdated: 2026-12-25
---

# Manage Conversation Templates

Create a template to give users a read-only set of files and instructions in **Chat**. You recommend models and choose connectors, network access, storage limits, and memory limits. Editing the source or draft does not change a published version.

## Edition scope

In the Community state, the fixed Admin can create, test, and publish templates on an owned personal Linux Node and use conversations without an enterprise License or organization grants. The Enterprise state requires organization-owned Nodes for shared templates; the organization ownership and grant steps below apply only to the Enterprise state. In either license state, enable hosting in [Node details](nodes-workspaces.md) and confirm that it is available first.

## Prerequisites

- Your account can manage templates. In the Enterprise state, enterprise administrator permission is required to manage template grants.
- At least one online, enabled Linux Node supports conversation hosting, and the source Workspace is registered and readable. The Enterprise state requires an organization-owned Node and does not allow personal Nodes to host shared templates. The Community state uses a personal Node owned by Admin.
- The Node must be able to run Bubblewrap. If memory limits are mandatory, ask the administrator to [verify enforcement before publishing](../deployment/node-linux.md#conversation-hosting).
- The source Workspace root cannot already contain `files/` or `scratch/`. Those names are reserved for each conversation's writable directories.

## Create, validate, and publish

**Review the whole source Workspace before publishing.** Users can ask the Agent to read published files. The source is fixed when you create the template. Hidden files and dependencies may be included. Remove private material yourself; don't rely on automatic exclusions. See [what publication includes](template-workspace-maintenance.md#what-publication-includes).

1. Open **Admin → Chat Templates** and select **New template**. Template names can repeat. Check the source Node and Workspace before editing a template with the same name.
2. Choose the source Node and Workspace, then enter the name and description. The complete Workspace is published; there is no included-path field. The source is fixed after creation; create another template to use a different Node or Workspace. Follow [Maintain a Conversation Template Workspace](template-workspace-maintenance.md) to separate maintainer documents from runtime template instructions.
3. Choose **Recommended models** and a **Default model**. In Community, choose from your available chat models. In Enterprise, the list covers organization models granted to the source Node’s organization. **Recommendations neither grant nor restrict model access.** Users can choose other chat models they have access to without a template update. Before publishing, check that the instructions and files can be shared with those providers. Configurations with the same name or upstream model appear separately and can be selected independently. The template stores only the selected configuration IDs and current name snapshots, not upstream model IDs, connection settings, or credentials; these are loaded from currently authorized configurations at runtime. While editing, unavailable configurations are removed and the default falls back to the first remaining option. Save, test, and publish are blocked when no configuration remains. Invalid references are never replaced by matching a name or upstream model. If an older template's selections are no longer available, select configurations again, save, and publish. Users choose reasoning effort in Chat. Templates do not configure tools, Skills, or model output limits.
4. Under **Associated connectors**, select connectors available to you in the source Workspace. Media Tools handles local editing only. For transcription or synthesis, associate the separate Speech Tools connector. In a shared template, select an organization instance and grant access to the conversation users. Before granting access, note that other commands in the same run may read the script’s raw API keys or proxy credentials. Use dedicated credentials with usage limits that you can rotate. Publication records instance IDs only. Each run checks the conversation user’s access and current availability. Association never grants access. Skills under `.agents/skills/` in the template are discovered automatically.
5. Select a network mode:
   - **No network:** sandboxed processes cannot access the network. Web tools and model Hosted Web are disabled. Connector scripts cannot retrieve settings or credentials. Transcription, synthesis and listing models or voices require network access. If FFmpeg is available in the sandbox, Media Tools can still edit audio and video locally without API keys.
   - **Unrestricted:** sandboxed processes, Node-local Web Fetch, available Web Search, and model Hosted Web can reach networks available to the Node. File and process isolation still apply.
6. Set the following limits in MiB, then save the draft:
   - **Total storage limit** and **Per-file upload limit**: The per-file limit always applies. Total storage is enforced only on Nodes with [hard limits enabled](../reference/configuration.md#conversation-quota).
   - **Sandbox memory limit**: The default is 1024, including for older templates without a saved limit. Nodes without memory controls can still host conversations but do not enforce this limit. On supported Nodes, each conversation has its own limit shared by all its programs, including those still running after a reply. The system may stop programs that run out of memory. If this happens repeatedly, raise the limit and publish. Retry once the conversation uses the new version.
7. While editing an existing draft, select **Test draft**. This validates the complete Workspace, exclusions, reserved paths, file types, symbolic links, models, connectors, network, and quotas without creating a test conversation, Agent session, or persistent directory.
8. Select **Publish**, confirm the settings, and wait for the result. Each successful publication gets a new version number. If the response is interrupted, check **Details** for a new version before publishing again.

If validation fails, check the path in the error. The root `AGENTS.template.md` must be a regular file. Fix broken links and links outside the allowed paths, remove unsupported files, and test again. [Check the file layout](template-workspace-maintenance.md#recommended-layout) if a published file is missing.

## Set the order of environments

In **Admin → Chat Templates**, select **Adjust order**. Drag a row number or use **Move up** and **Move down**, then select **Save order**. The list includes active templates across all pages. If the list changes, cancel and reopen it before trying again.

In Chat, users see only the published environments they can access, in the saved order. New templates follow those already sorted. Saving does not publish a draft or change a user’s last selection.

## Published versions, template status, and access

After you confirm **Disable version**, **Archive**, or **Delete**, the dialog stays open until the result is known. If the operation fails, you can retry or cancel. If the result is unclear or the list fails to refresh, reload the list and check the template before repeating the action.

- **Details** lists versions newest first. Compare the file count, size, and publication time to confirm the result.
- **Disable version** prevents new conversations and later automatic upgrades from selecting that version. Existing conversations already bound to it remain available.
- Publishing does not interrupt active tasks. The next run switches versions only when it starts successfully and accepts the message. If the update fails, sending fails but the previous version, history, and writable files remain intact. The next send retries the update.
- **Archive** keeps the template in the admin list but prevents new conversations from using it. **Delete** removes it from both the admin list and the environment picker for new chats. Existing conversations keep their original template name and last active version.
- **Enterprise access:** Select **Grant**, then choose the organization that owns the hosting Node or one of its descendants. **Selecting the root makes the template available to everyone in the enterprise.** You cannot grant access to an individual. Users can start and continue their own chats without gaining access to the Node, source Workspace, files, or terminal.

**Success:** the template is shown as **Published**, and an authorized user can explicitly select it from the main **Chat** entry.

Maintain the source directory: [Maintain a Conversation Template Workspace](template-workspace-maintenance.md).

Next: [Choose an environment and start a chat](../workbench/hosted-conversations.md).
