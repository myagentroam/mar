---
title: Find and Configure Skills and MCP
lastUpdated: 2026-12-12
---

<a id="favorite-and-install-skills"></a>

# Find and Configure Skills and MCP

Skills give an Agent reusable instructions. MCP servers connect it to tools and services. Choose the right place for your task:

- **Admin → Skill Configuration**: install or update a Skill or MCP server on a Node or Workspace.
- **Admin → Skill Sources**: manage sources and the available catalog.
- **New Session → More → Loaded Skills**: check the Skills a Workspace can use without changing the installation.

Node-level configuration applies to its Workspaces, while a same-named Workspace configuration takes precedence. Choose the target Node and, when needed, its Workspace before installing; this target picker does not change the active Workspace in the workbench. Available operations depend on your catalog access, target permissions, and Node status. Personal sources are managed by their owner; organization and enterprise sources require the corresponding permissions.

In **Skill Configuration**, use **Configurable Skills** to select an available catalog entry and install it, and **Skills in Current Target** to inspect, update, reinstall, or remove Skills already on the target. Updating replaces the installed copy with the selected catalog version; reinstalling restores that version. If files conflict, inspect the target before approving an overwrite.

Removing an installation does not remove the catalog entry or its source. The **Loaded Skills** view and Composer's `/` Skill list read only the Node account's `~/.agents/skills` and Workspace `.agents/skills` directories, not the `.claude/skills` compatibility directory. Entries show their source; a same-named Workspace Skill takes precedence. Install, update, and removal remain in **Skill Configuration**.

Search and filters cover the whole catalog you can access, not just the 20 items on the current page. If an installed item loses its catalog entry, it stays visible but may no longer be available to reinstall.

## Skill sources and installation

**Use trusted sources and networks only.** The Server reads the default branch. HTTPS Git and `skills.sh` search and trending requests skip TLS certificate checks. SSH skips host fingerprint checks. Encryption alone does not verify the remote identity. For SSH with Compose, [check the deployment account’s SSH configuration](../getting-started/server-installation.md).

When management writes are enabled, only system administrators can enable or disable the preinstalled `skills.sh` source and Official MCP Registry; neither can be deleted. This includes the fixed `admin` account in Community mode and does not grant management access to organization sources, other users' personal sources, or enterprise catalogs. The default `skills.sh` source can be disabled but not deleted.

In **Skill Sources**, use **Source Skills** to browse an enabled source and **Catalog Skills** to manage entries already added. Repository sources load automatically; for `skills.sh`, enter a name or description keyword to search. From a Skill card, select **Add to catalog**, choose its personal, organization, or enterprise availability, and optionally mark it **Featured** or assign up to 10 **Tags**. Catalog entries can be searched by name, description, or category; you can edit their Featured status and Tags or check for updates. These settings organize catalog discovery; they do not install or update target copies. Check the source and version before adding a Skill. Catalog updates do not automatically update installed copies: confirm the new version and install it on each intended target.

**Check for updates** compares the latest repository Commit and the newly parsed name and description without modifying the catalog. An explicit upgrade can repair stale descriptions even when the Commit is unchanged; it preserves that version's content and does not change installed copies.

Repository sources require a recognizable Git revision; direct download URLs are not supported. Public Git repositories can use HTTPS; SSH sources use `git@host:owner/repo.git`. HTTPS URLs must point directly to a repository; redirects are not supported. The repository root or a standard Skills directory can be used, and the Server can access public, private, or local addresses. Each user can add and manage their own personal source; organization and enterprise sources require the corresponding permissions.

Choose an online Node and optionally its Workspace in **Skill Configuration**. Check the environment, then install, update, or reinstall. Node installations use the service account's `~/.agents/skills`. On first install, MAR checks or creates a `.claude/skills` compatibility link; if an existing directory cannot be safely linked, it maintains a compatibility copy instead. Workspace installations maintain `.agents/skills` and `.claude/skills` copies, with managed local Git exclusions rather than changes to the tracked `.gitignore`. Linux and Windows are supported; when Windows cannot create directory links, it uses managed copies. A Node or browser interruption does not automatically retry an installation. If confirmation times out, refresh the target's actual status before deciding whether to retry. Unknown installed versions can be reinstalled; inspect permission, target path, and environment errors before trying again. MAR does not follow or overwrite a Skill root that escapes the Workspace.

To see a Workspace's shared skills, open the Workspace and choose **Loaded Skills** from the menu next to **New Session**. This list and the Composer's `/` skill list read only the Node account's `~/.agents/skills` and the Workspace's `.agents/skills`, not the `.claude/skills` compatibility directories. Entries show their source, and a same-named Workspace skill takes precedence. Installation and removal remain in **Skill Configuration**; removing a Workspace override can expose a same-named Node entry again.

## MCP servers

HTTPS requests to official and custom MCP registries skip TLS certificate verification, with no system setting to change this. These requests remain encrypted but do not verify the remote identity, so use only trusted registries and networks. This applies to registry discovery, not to connections from a Node to an MCP server.

In **MCP Sources**, search an enabled Registry, inspect the server and pinned version, and add it to the available catalog. In **Skill Configuration**, switch to the MCP tab, select the online Node or Workspace, and install the intended entry. Node installation uses the Node account's command environment: npm-based entries may download a pinned package via `npx`. MAR validates initialization and reads at least one tool before saving the configuration. Resolve network, authentication, package, or system dependency errors on that Node before retrying.

Changes affect new or reopened Agent sessions, not an already running session. Removing the configuration does not clear npm caches. Environment variables and request headers refer to names in **Environment Secrets**, not secret values; add a missing referenced secret before using the MCP. Use **Loaded MCP** beside **New Session** to inspect the effective Workspace and Node configuration.

For Playwright, add a pinned Registry version and install it on the intended target. Its default browser is headless, each Agent session has an isolated browser context, and browser state is not retained after the session. The Node must be able to run the package and access the target site. If tools are unavailable, verify the target and installation and start a new session.
