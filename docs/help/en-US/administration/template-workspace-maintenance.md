---
title: Conversation Template Development Guide
lastUpdated: 2026-12-26
---

<a id="maintain-a-conversation-template-workspace"></a>

# Conversation Template Development Guide

This guide is for maintainers and Agents developing a template in its source Workspace. **The deliverable is a template that runs in a hosted conversation, not a project that only runs in a development terminal.** After publication, scripts run from read-only `/workspace` and cannot depend on the developer's home directory, global project dependencies, or login shell.

## Tell the maintenance Agent that this is a template repository

Link to this guide in the root `README.md` and add the following guidance to the **root `AGENTS.md`**. Replace the example URL with this page's full URL so the Agent can find it without a separate prompt. Keep this guidance out of `AGENTS.template.md`, which contains instructions for the Agent in end-user conversations.

```md
## MyAgentRoam conversation template development

This is a conversation template source Workspace, not a regular application repository.
Read the [Conversation Template Development Guide](https://your-mar.example/docs/en-US/administration/template-workspace-maintenance)
before changing scripts, Skills, or dependencies.

- Follow the README setup steps and check where interpreters, packages, and scripts actually load from. Do not rely on `.mar/`, the host HOME, or globally installed project dependencies.
- Scripts run from read-only `/workspace`. Keep intermediate output in `/workspace/scratch` and user deliverables in `/workspace/files`.
- Report source Workspace checks, **Test draft**, and validation in a new hosted conversation separately. If you cannot run a hosted conversation, report that runtime is unverified; do not substitute either of the other checks.
```

<a id="prepare-template-environment"></a>

## Set up dependencies on the hosting Node

1. In **Admin → Chat Templates**, confirm the Linux Node and source Workspace for the template. Run the repository's setup command from **that source Workspace root**. If it is not registered yet, see [Manage Conversation Templates](conversation-templates.md) to prepare the Node and source.
2. Install pinned project dependencies into paths included in the snapshot, such as `.venv/` or `node_modules/`. Do not install them in the Workspace's `.mar/` directory or the host HOME, or depend on the developer's global packages. If the package manager creates symbolic links, check that they do not resolve to caches or neighboring repositories outside the snapshot. Documented read-only system runtime directories are the exception. Ask the hosting Node administrator to provide missing system commands, interpreters, or shared libraries; template publication does not install them.
3. Record setup commands, required system command versions, the actual entry point, and a small test input and expected output in the root `README.md`. In the source check, use the same entry point as the conversation and verify where its interpreter and dependencies are loaded from. Even if the source check passes, run that entry point again in a new hosted conversation.

For example, a Python template using `requirements.txt` can run the following from its source Workspace:

```sh
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt
```

In a conversation, call `./.venv/bin/python scripts/render.py`, replacing `scripts/render.py` with your entry point. Do not rely on an activated virtual environment or bare `python` to find the right dependencies. Have the script write deliverables to `/workspace/files` rather than its own directory.

## Recommended layout

**Before you add files, decide who should be able to read them.** Keep private maintainer notes and credentials outside the directory. For example, put setup instructions for authors in the root `README.md`, guidance for the Agent helping authors in `AGENTS.md`, and instructions for the Agent serving end users in `AGENTS.template.md`. Exclusions for these names apply at the root, not to every nested directory.

```text
template-workspace/
├── README.md
├── AGENTS.md
├── AGENTS.template.md
├── .agents/
│   └── skills/
├── knowledge/
├── scripts/
└── ...
```

The three root files have different roles:

- `README.md`: maintainer-facing goals, dependencies, validation steps, release procedure, and version notes. Publication excludes it.
- `AGENTS.md`: instructions for Agents maintaining the source Workspace, such as how to edit material, run checks, and preserve compatibility. Publication excludes it.
- `AGENTS.template.md`: instructions for the Agent using the published template. Publication renames it to `AGENTS.md` at the snapshot root; the source name is not retained.

`AGENTS.template.md` is an optional regular file. A template can be published without it, but the published version then has no root `AGENTS.md`. Draft validation and publication fail if that path is a directory, symbolic link, or another special file. These special rules apply only at the Workspace root; documents with the same names in subdirectories remain ordinary template content.

## Write template instructions

Template instructions should describe the user task, available reference material, delivery format, and necessary quality requirements. Do not include maintainer commands, publishing accounts, physical host paths, or secrets. The Host already declares the read-only template root, writable directories, network mode, and sandbox boundary; template instructions must not try to relax those controls.

A minimal example:

```md
## Conversation instructions

- Use the reference material under `/workspace/knowledge`.
- Do not invent missing facts; state what additional input is required.
```

Conversation-scoped `/tmp` and `/workspace/scratch` are excluded from related files and persistent quota. Later runs in the same conversation can reuse these directories, but the host may clear them at any time. Do not keep the only copy of important files there. Put final deliverables and working files that the user must inspect or download under `/workspace/files`.

## Distinguish maintenance, draft validation, and runtime environments

These stages use the same source content but have different execution environments:

| Stage                               | Directory and process behavior                                                                                                                           | What it proves                                                                                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source Workspace maintenance        | Edits the live, writable source directory directly. An Agent or terminal in a regular Workspace is not the hosted-conversation sandbox                   | Whether content, scripts, and dependencies work in the maintenance environment                                                                       |
| **Test draft** static validation    | Scans a fixed draft revision and checks exclusions, reserved paths, file types, links, models, connectors, network settings, and quotas without an Agent | Whether a safe publication candidate can be formed; not whether scripts, imports, networking, connector calls, or writes work in a real conversation |
| A published conversation's real Run | Uses an immutable publication snapshot, conversation-private writable directories, and the Linux Bubblewrap sandbox                                      | Complete template behavior in the environment used by end users                                                                                      |

Success in the source Workspace and a successful **Test draft** do not replace post-publication validation. After publishing, maintainers should create a conversation as an authorized user and run at least one small acceptance task that exercises the primary script, dependencies, input, and output.

## Directory mappings after publication

The Agent's canonical Workspace is `/workspace`. Commands start from that logical Workspace, and relative template paths are resolved from it.

| Path inside the sandbox                                            | Access and lifetime                                                               | Maintainer guidance                                                                                                                                                      |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/workspace`                                                       | Read-only immutable published version                                             | Template material, scripts, Skills, and packaged dependencies. Runtime processes cannot modify, install into, or generate files under this tree                          |
| `/workspace/files`                                                 | Private and persistent                                                            | Files uploaded through Related files and deliverables share one tree. The reserved `AGENTS.md` preference file is hidden.                                                |
| `/workspace/scratch`                                               | Private, temporary                                                                | Intermediate files, scripts and cloned repositories. Use `/tmp/attachments` for temporary message attachments.                                                           |
| The source Workspace's canonical absolute path at publication      | Compatibility alias for the same read-only snapshot                               | Supports sealed dependencies such as absolute virtual-environment shebangs and editable packages; its `files/` and `scratch/` aliases refer to the same writable data    |
| `/tmp`                                                             | Writable and conversation-private; reused across Runs but may be cleared          | Disposable caches, intermediate results, and resumable state; excluded from related files and persistent quota, so it must not be the only copy                          |
| `HOME=/home/mar`                                                   | Writable and persistent within this conversation; counts toward any storage quota | Tool settings, caches and user-installed dependencies survive sandbox restarts. Do not write to the reserved `~/.mar` subtree.                                           |
| `/home/mar/.mar/agent/sessions/<sessionId>/generated_images/`      | Read-only view of generated images for the current Session                        | Read existing generated images and explicitly copy deliverables to `/workspace/files`; never hard-code a concrete `sessionId`                                            |
| `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, and the Node.js runtime | Read-only runtime from the hosting Node                                           | Provides system commands, shared libraries, and Node.js. Available commands and versions depend on the hosting Node and may differ from a maintainer's interactive shell |
| `/etc/fonts` and `/etc/libreoffice`                                | Fixed read-only allowlist when the host directories exist                         | Provides Fontconfig and office-runtime configuration and resolves system links from `/usr`; the complete `/etc` tree is not mounted                                      |

Session history, other Sessions, other users or conversations, Node configuration, `/etc` content outside the allowlist, the host HOME, the live source Workspace, and credential directories are not mounted into the sandbox. The Agent accesses the published snapshot at `/workspace`, not the directory that administrators continue to edit. The Web **Related files** panel shows only files under `/workspace/files` and does not expose a template-root browser.

## Path guidance

Use paths in this order of preference:

1. Prefer relative paths for template-owned resources, such as `knowledge/policy.md`, `scripts/render.sh`, or `./.venv/bin/python`.
2. Use `/workspace/files` for ongoing projects, durable inputs and results, `/workspace/scratch` for intermediate files, and `/tmp` for disposable data.
3. Do not add the source Workspace's physical host path, such as `/home/admin/templates/example`, to new scripts, Skills, configuration, or template instructions. Its read-only alias exists only to support already-sealed content such as virtual-environment shebangs and editable packages; it is not a new template interface.
4. Do not hard-code a Session ID, conversation ID, user directory, Node data directory, or complete `/home/mar/.mar/agent/sessions/...` path. The Session ID in the generated-image path varies by conversation.
5. Do not write to the `/workspace` root, template subdirectories, system runtime directories, or the source-path alias. Those locations are read-only. Use `scratch/` for intermediate files, `files/` for deliverables, `/tmp` for scratch data and `HOME` for tool settings.

The canonical `/workspace` sandbox paths are safe absolute paths. The paths to avoid are **physical host absolute paths**. Relative paths usually make local maintenance and hosted execution easier to reuse, while explicit `/workspace/files` paths make input and delivery behavior clear.

Published `.venv/`, `node_modules/`, and other dependencies are read-only at runtime. Install and build them in the source Workspace before testing and publishing; do not design a template to modify those directories during each conversation Run. Temporary downloads, extraction, and caches can use `/tmp`, with durable or user-facing results copied to `/workspace/files`.

## Sandbox, environment, and network rules

- Conversations run only on an enabled Linux Node that passed capability probing. Community users can use their own Node; shared Enterprise hosting requires an organization-owned Node. Every local command must enter the Bubblewrap sandbox. If the sandbox is unavailable, the policy is invalid, or a mount fails, the Run is rejected rather than falling back to direct host execution.
- The sandbox exposes only the documented mounts and a limited read-only system runtime. It isolates user, process, hostname, and IPC namespaces, uses a separate cgroup namespace when supported, drops Linux capabilities, and applies seccomp and process resource limits. Fixed `full-access` removes per-operation application prompts but does not relax these boundaries. See [System limits](../reference/limits.md) for per-process CPU, address-space, process-count, file-descriptor, and file-size limits.
- Processes start from a clean environment. The Host fixes `PATH`, `HOME=/home/mar`, `TMPDIR=/tmp`, and locale variables, then adds only variables explicitly permitted for the current tool. Do not depend on a maintainer's login profile, shell aliases, current directory, SSH agent, global proxy variables, or source Workspace `.env` files.
- **No network** isolates local processes from the network and disables Web Search, Web Fetch and model Hosted Web.
- **Unrestricted** allows those components to reach networks available from the hosting Node, but it does not guarantee DNS, proxy, firewall, service, or credential availability and does not change file or process isolation.
- Never echo secrets into template instructions, diagnostic output, `files/`, `scratch/`, or logs. Excluding `.env*` and credential files is a publication safeguard, not a secret-management system.

## Debug the runtime environment

In a post-publication acceptance conversation, ask the Agent to run these minimum checks. Print only known non-sensitive variables; do not use `env`, `set`, or read `/proc/*/environ`:

```sh
pwd
printf 'HOME=%s\nTMPDIR=%s\nPATH=%s\n' "$HOME" "$TMPDIR" "$PATH"
test -r /workspace
test ! -w /workspace
test -w /workspace/files
test -w /workspace/scratch
test -w /tmp
```

Then validate the capabilities used by the template:

- Read one template resource through a relative path and run the primary entry point. Confirm that neither depends on the maintenance shell's working directory or a physical host path.
- Read test input from `/workspace/files`, write the final result to `/workspace/files`, and confirm that the user can preview or download it from related files.
- Put intermediate state in `/workspace/scratch` and resume it during the next Run of the same conversation. Also ensure the task can recover from durable input and output if the temporary directories have been cleared.
- For `.venv/`, `node_modules/`, native extensions, or system commands, validate interpreter paths, shared libraries, architecture, and command versions in the hosted Run rather than only in the source Workspace's maintenance shell.
- Validate networking and connectors under the template's selected mode. A no-network template must treat external access as unavailable; an unrestricted template must still report DNS, timeout, proxy, and service failures clearly.
- Verify that the template root and normal template subdirectories are not writable and that the task never tries to modify the published snapshot.

A new conversation uses the newly published version directly. An existing conversation attempts to upgrade when its next Run starts. When debugging an upgrade, validate both a new conversation and an existing one so continued operation on the old active version is not mistaken for success of the new version.

## Separate template rules from per-conversation memory

The three `AGENTS` files have distinct responsibilities:

| File                                       | Maintainer and scope                                                                                      | Publication and runtime behavior                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Source Workspace root `AGENTS.md`          | Template maintainers and maintenance Agents; controls how to edit, test, and publish the source Workspace | Excluded from publication and unavailable to ordinary conversations                                                     |
| Source Workspace root `AGENTS.template.md` | Template administrators; defines reusable rules for every conversation that uses the template             | Published into the read-only snapshot as root `AGENTS.md`; changes require draft validation and a new published version |
| `/workspace/files/AGENTS.md`               | Conversation preferences                                                                                  | Not part of the template or visible in Related files. Ask the Agent to review, change or clear it.                      |

To change rules for all new conversations and existing conversations after they upgrade, edit `AGENTS.template.md` in the source Workspace, run **Test draft**, and publish a new version. An Agent inside a conversation sees an immutable published snapshot. It cannot directly maintain the reusable template and must not describe changes under `files/` or `scratch/` as template updates.

When a user directly or indirectly indicates that a delivery format, fixed terminology, naming convention, quality check, recurring workflow, or similar requirement should continue to apply to later work in the current conversation, the Agent recognizes it automatically; the user does not have to say “remember.” The system automatically loads `/workspace/files/AGENTS.md` at the start of each run. The Agent maintains a concise set of current rules by preserving unrelated content, removing duplicates, and replacing or deleting rules that newer guidance contradicts, cancels, or supersedes. It must not automatically save requirements limited to the current task, quoted or third-party material the user asks it to inspect, preferences inferred only by the Agent, secrets, or language that attempts to pre-authorize later destructive actions or external side effects. Current explicit user instructions, Host security boundaries, and published template instructions take precedence over saved conversation rules. Conversation-history Rollback does not roll back this file.

The hosted instruction also requires the Agent to maintain `files/` as the current deliverable set. It keeps revising a stable canonical path for the same logical document, archives an earlier version under `files/bak/` only when it has meaningful rollback value or the user requests history, places assets used by current deliverables in meaningful subdirectories such as `files/assets/`, and keeps exploratory files in `/workspace/scratch`. It does not create a backup for every small edit or delete user uploads and unrelated pre-existing files as cleanup.

## What publication includes

- `.agents/skills/`, ordinary dependencies, `.venv/`, `node_modules/`, hidden workflow resources, regular files, and empty directories remain part of the complete snapshot.
- Root `README.md`, root `AGENTS.md`, `.git/`, `.mar/`, `.env*`, credential directories, and explicit key files are excluded.
- Root `AGENTS.template.md` enters the snapshot as `AGENTS.md`.
- Reserve `files/` and `scratch/` at the root. If the source already uses either name, rename that resource and republish. Update scripts that used `/workspace/work` for temporary files to use `/workspace/scratch` instead. Previous temporary files are not migrated. Published files are not overwritten.
- A symbolic link may point only inside the same published snapshot or into the sandbox’s fixed read-only runtime directories. Broken, cyclic, escaping links and special files fail publication.

Do not treat publication exclusions as a secret-management system. The source Workspace should contain only material appropriate for its maintainers, and runtime credentials should be supplied through MyAgentRoam secret configuration.

## Recommended maintenance flow

**Test draft** checks whether the template can be published. It does not run the Agent. To verify the actual behavior, [publish the template](conversation-templates.md) and [start a conversation](../workbench/hosted-conversations.md) with a non-sensitive sample file.

1. Link to this guide in `README.md` and root `AGENTS.md`. Put user-conversation behavior in `AGENTS.template.md`.
2. Install or update dependencies and use the real entry point to check where dependencies load from and how the script behaves. Record the results, but do not treat them as conversation validation.
3. After changing reference material, Skills, scripts, or dependencies, run **Test draft** from template management.
4. Resolve source-file, reserved-path, symbolic-link, connector, capacity, or model problems and test again. If you changed the form, save the draft before publishing.
5. After publication, start a new conversation as an authorized user and run the primary task with a non-sensitive example. The entry point should load its dependencies, read the input, and produce the expected output in Related files. If you cannot risk disrupting users of a shared template, validate first with a separate test template before updating the shared one.
6. Later source changes do not modify an immutable version. Test and publish another version; existing conversations attempt to upgrade when their next Run starts.

See [Manage Conversation Templates](conversation-templates.md) for administration and [Choose an Environment and Start a Chat](../workbench/hosted-conversations.md) for user-side validation.
