<p align="center">
  <img src="docs/assets/mar-logo.png" width="76" alt="MAR" />
</p>
<h1 align="center">MyAgentRoam</h1>
<p align="center"><strong>Agent First. Work Anywhere.</strong></p>
<p align="center">A self-hosted workbench for your coding agents. Run tasks on your machines; follow progress and review changes from a desktop or phone.</p>
<p align="center"><strong>MAR Agent · Codex · Claude Code · OpenCode</strong></p>
<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#why-mar">Why MAR?</a> ·
  <a href="#work-anywhere">Work Anywhere</a> ·
  <a href="#agent-network">Agent Network</a> ·
  <a href="https://myagentroam.dev">Website</a> ·
  <a href="docs/help/en-US/getting-started/overview.md">Documentation</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>
<p align="center"><sub>Apache-2.0 core · source-available product/EE · <a href="LICENSING.md">Exact licensing scope</a></sub></p>

<a id="why-mar"></a>

## Why MAR if you already use Codex or Claude Code?

**Keep your coding agent. Add a workbench for following its work across machines and devices.** You do not need to switch to MAR Agent: start sessions in MAR with Codex, Claude Code, or OpenCode, using the projects and tools on your own machines.

- **Step away from the desk, not the task.** Start work from your desktop, then check progress or send guidance from your phone. Closing the browser does not automatically stop an active session on the execution machine.
- **Review the work beside the conversation.** Inspect project files, Git changes, terminal output, and generated deliverables without relying only on the Agent's final summary.
- **Use multiple agents in one place.** Manage sessions across supported agents and work machines in one interface. Use separate sessions for implementation and review; available controls depend on the Agent.

If a local CLI already covers your workflow, MAR is optional. It is for when you want cross-device access, multiple sessions, and a shared place to inspect results. Remote use requires a reachable self-hosted Server and an online execution machine.

[Get started](#get-started) · [Explore Agent collaboration](#agent-network) · [Meet MAR Agent](#mar-agent)

<p align="center">
  <img src="docs/assets/mar-bot-wave.png" width="148" height="148" alt="MAR Bot, a pixel robot waving" />
</p>

![MyAgentRoam workbench: continuous conversation, execution details, recorded file changes, and project Git status](docs/assets/workbench-hero.en-US.png)

_Product screenshots show the real Web interface with synthetic demo data, not customer sessions, actual task completion records, or performance evidence._

## Agent First

**Not an IDE with an AI sidebar. A workbench built around Agent execution.**

The Agent is the primary worker. Your browser is where you **set direction, steer execution, and review the result** — with the project's files, Git, and terminal right beside the conversation.

People define goals and constraints, make key decisions, and review outcomes. Agents carry out authorized work using the project's real tools and environment. **Agent First does not mean permission-free execution or skipping human judgment.**

> **Set direction → Let Agents work → Inspect evidence → Refine and continue**

## Work Anywhere

**We recommend the MAR PWA on both desktop and mobile.** Open the workbench in your browser and choose “Install app” or “Add to Home Screen.” If neither option is available, use the web version.

**MAR Desktop** is experimental and currently supports only Windows x64.

**Your phone is a way to stay involved, not a development machine you need to configure.** Agents run on your work Nodes; your browser is where you check progress, send guidance, and review results. Mobile access is part of the design, not an afterthought: work should not require sitting in front of the machine doing the execution.

Closing the browser or putting it in the background does not automatically stop an active session on the Node. Use your phone for progress, notifications, files, and short replies; keep complex diffs and long terminal work on desktop. Anywhere access requires connectivity to your self-hosted Server and the relevant Node to be online for live work — it is not offline execution. [Continue from mobile](docs/help/en-US/workbench/mobile.md).

<details>
<summary>See the conversation and progress on mobile</summary>

<img src="docs/assets/workbench-mobile.en-US.png" width="390" alt="Mobile workbench: session progress, recorded file changes, context usage, and Composer" />

</details>

## Agent Network

**One question. Multiple independent sessions. A shared body of evidence.**

Use a coordinator to distribute work, researchers to explore alternatives, and a separate reviewer to challenge results. Sessions work in the same authorized Workspace, exchanging messages and artifacts through the existing MAR environment.

![Agent Network: coordinator, independent review, and native collaboration records](docs/assets/agent-network.en-US.png)

_User-defined session roles coordinate work; Agent Network is not a separate orchestration dashboard._

- **Independent sessions** persist their own history and parent relationships and can be revisited across task turns.
- **The collaboration network** shows session relationships and activity. Keep the coordinator on the main surface while inspecting another session in the auxiliary surface.
- **Explicit handoffs** carry the question, scope, and artifact to inspect; a received message is not proof of completion.
- **Reviewable work** stays in shared files and visible session histories. Concurrent writers still need non-overlapping scopes.

In the product, MAR Agent uses native **`agent_*` collaboration tools** to create, message, inspect, wait for, and stop authorized sessions. Relationships support up to three levels: root, child, and grandchild. Other Agents can coordinate through **marctl**, which also provides on-demand management of models, titles, persistent instructions, and schedules. Session relationships do not expand authorization or imply automatic task ownership or a workflow engine. [Agent collaboration](docs/help/en-US/runners/mar-agent.md#advanced-subagent-control) · [marctl session management](docs/help/en-US/operations/marctl.md#coordinate-workspace-sessions).

<details>
<summary>See session relationships in the collaboration network</summary>

![Coordinator and four child sessions on the collaboration canvas](docs/assets/session-tree.en-US.png)

</details>

## Chat, memory, and Mini Apps

Start a hosted chat from an authorized environment without opening a coding Workspace. Group chats by project and open related files beside the conversation. When memory is enabled, review and correct personal and project summaries separately. A chat only uses project memory from its current project.

In supported environments, open the Node Browser alongside a conversation. With Browser Use enabled, the Agent can work from the same page as you. In a supported chat, you can also ask the Agent to create a Mini App, preview it before publishing, and open it as a widget or standalone page when the app provides that entry.

[Hosted Chat and memory](docs/help/en-US/workbench/hosted-conversations.md) · [Node Browser](docs/help/en-US/workbench/hosted-conversations.md#open-the-browser-in-a-chat-chat-browser) · [MAR Mini Apps](docs/help/en-US/workbench/mini-apps.md)

<a id="mar-agent"></a>

## MAR Agent, inside the workbench or on its own

**RWC + GC · Steer · Code Mode · Subagents · Auto · Skills / MCP**

MAR Agent provides session continuation, planning, Skills, MCP, and tool orchestration. Use Agent Network in the workbench, or use the SDK and CLI independently with an optional subagent extension.

The SDK, CLI, and workbench share the same MAR Agent core. [Configure MAR Agent](docs/help/en-US/runners/mar-agent.md).

**Auto mode** uses the main model's self-classification of tool actions to reduce unintended actions with minimal execution overhead. It is not a sandbox or an independent security boundary; existing Host and operating-system restrictions still apply.

### RWC + GC: Manage context through long tasks

- **Context GC:** Set Context GC to Automatic for a model to reclaim eligible tool inputs and outputs incrementally. MAR Agent checks GC again before preparing a rolling summary and reassesses usage if that check reclaims context.
- **RWC:** When compaction is needed, MAR Agent folds older history into one rolling summary and prioritizes keeping recent complete model turns and tool results intact when capacity allows. The summary can be prepared in the background, but the next request may wait near the limit. Automatic Compact also works when routine GC is off, and you can still run Compact manually.

Neither mechanism deletes the original conversation history or provides unlimited, lossless memory.

### Keep momentum. Keep the work reviewable.

- **Compose tool work:** with Code Mode enabled, MAR Agent can combine permitted tool calls in JavaScript and return selected results, reducing intermediate model round trips.
- **Follow the process:** inspect context usage, plans, tool output, file changes, and terminal activity rather than relying only on an Agent's final summary.
- **Continue deliberately:** queues, steer, Goal mode, and schedules offer different ways to move work forward. Goal mode changes queue and permission behavior; scheduled runs automatically approve tool permission requests. Use them only within a scope you trust.

[Context and plans](docs/help/en-US/workbench/context-and-plan.md) · [Steer, queues, and Goal](docs/help/en-US/workbench/composer.md) · [Scheduled sessions](docs/help/en-US/workbench/sessions.md) · [Code Mode and tools](docs/help/en-US/runners/mar-agent.md)

### Schedule recurring work in a Workspace

Run regular build checks or review summaries on a Node that supports scheduling. Pick a Workspace and a prompt, then reuse an existing session or create a new one for each run. Task cards show the next run, pause status, and a link to execution records.

Use one-time, daily, weekly, or monthly rules. Nodes that support hourly schedules also let you pick multiple minutes past each hour, such as `:15` and `:45`. Scheduled runs automatically approve tool permission requests; Agent sandboxes and host restrictions still apply. [Scheduled tasks](docs/help/en-US/workbench/sessions.md#scheduled-tasks).

<details>
<summary>See the schedule cards, editor, and mobile minute selection</summary>

![Desktop schedule cards with next run, status, and execution records](docs/assets/schedule-cards.en-US.png)

![Desktop schedule editor with execution Node, Workspace, session, and prompt](docs/assets/schedule-editor.en-US.png)

<img src="docs/assets/schedule-minutes.en-US.png" alt="Mobile hourly schedule with minutes 15 and 45 selected" width="320" />

</details>

## From execution to reviewable results

Choose an authorized Node and Workspace, create or resume an Agent session, and use the project's files, Git state, and terminal in one workbench. Enterprise sharing lets authorized teammates pick up accessible work without configuring the same environment on every computer.

[Explore sessions](docs/help/en-US/workbench/sessions.md) · [Files](docs/help/en-US/workbench/files.md) · [Git changes](docs/help/en-US/workbench/git-changes.md) · [Web Terminal](docs/help/en-US/workbench/terminal.md)

<details>
<summary>See project files and the auxiliary work surface</summary>

![Project file tree and unified auxiliary work surface beside the conversation](docs/assets/workbench-files.en-US.png)

</details>

### Inspect the change, not just the final summary

Supporting MAR Agent Nodes preserve a read-only diff for each `apply_patch` operation, including files and added/removed line counts. Later edits do not change that recorded result. This is not the task's net change and does not cover arbitrary shell writes. Use Git changes and history to inspect the current project state.

Quote a passage from a reply, file, or diff and attach a note to direct the Agent to the exact issue. A quote is a snapshot; later source edits do not change it. [Quote a selected excerpt](docs/help/en-US/workbench/file-reference-and-attachment.md#quote-a-selected-excerpt)

<details>
<summary>See a file change under review</summary>

![Read-only diff showing three change blocks from one tool operation](docs/assets/workbench-review.en-US.png)

</details>

<details>
<summary>See an excerpt with a review note</summary>

![A marked diff line with a note to check the transaction boundary](docs/assets/workbench-review-quote.en-US.png)

</details>

### Inspect deliverables beside the conversation

The file window supports code and text, images, PDFs, modern Office documents, and common audio/video formats. Text editing, find, and symbol navigation follow Node capabilities. Preview saved Workspace HTML in the auxiliary surface while retaining source drafts. HTML can run scripts: preview only trusted content. This is not an isolated general-purpose browser or a full IDE. [Files and previews](docs/help/en-US/workbench/files.md) · [Per-operation changes](docs/help/en-US/workbench/conversation.md#inspect-this-file-change).

<details>
<summary>See an HTML deliverable preview</summary>

![Workspace HTML deliverable preview beside the Agent conversation](docs/assets/workbench-preview.en-US.png)

</details>

## Get started

### npm Quick Start

Quick Start defaults to Community and runs Server, its own MySQL, and optionally a local Node and search on loopback HTTP. Server has a normal dependency on the matching Node, whose npm installation also prepares Chromium. Once Server and its required dependencies are available in your npm registry, use Node.js `>=24.12` on a verified Linux x64 or Windows x64 system:

```bash
npm install @myagentroam/server
npx --no-install mar-server setup
npx --no-install mar-server run
```

By default, the local Node registers automatically when you start `run`; no separate Node installation or registration is needed. Pass `--no-node` to `setup` to disable that Node, not its npm dependencies or Chromium preparation; use `--no-searxng` to skip local search preparation. Windows requires `tar` and supports external SearXNG, not managed SearXNG. Follow the [npm Quick Start](docs/help/en-US/getting-started/npm-quick-start.md) for first sign-in, Workspace access, remote access, and updates. Remote access requires your own secure network entry point; setup does not configure one.

### Docker Compose deployment

The standard deployment uses Docker Compose on a Linux host with a real host UUID and an HTTP or HTTPS entry point. Work Nodes support Windows, Linux, and macOS with Node.js `>=22.13`; native Server requires Node.js `>=24.12` and MySQL 8.4.

Start with the blank-secret [Compose environment template](.env.example); configure it using the deployment guide before starting services. Server deployment alone does not install a Node executor.

1. [Check the prerequisites](docs/help/en-US/getting-started/prerequisites.md) and [deploy Server and Web](docs/help/en-US/getting-started/server-installation.md).
2. [Sign in for the first time](docs/help/en-US/getting-started/first-login.md) and change the initial administrator password before allowing public access.
3. [Install and register a Node](docs/help/en-US/deployment/node-installation.md) using the exact version identified by your product release manifest.
4. [Register a Workspace](docs/help/en-US/getting-started/register-workspace.md) and [configure MAR Agent](docs/help/en-US/runners/mar-agent.md), or prepare your chosen external Agent under the Node service account.
5. [Start your first Agent session](docs/help/en-US/getting-started/first-agent-session.md). Confirm that the Node is online, files open, and the Agent responds.

After deployment, open `/` to enter the workbench (`/console`); `/docs/` serves bilingual help.

### Self-hosted, with explicit data boundaries

Workspace files and execution stay on your Node. Your Server stores accounts, authorization, and managed model credentials; query APIs do not return saved model API keys or OAuth tokens. Configured model requests send context to the selected provider, so self-hosting does not mean that model context never leaves your infrastructure. Protect both Server and Node, their backups, and the permissions of their service accounts.

[Data and security](docs/help/en-US/concepts/data-and-security.md) · [Production security checklist](docs/help/en-US/deployment/security-checklist.md)

<details>
<summary>How Browser, Server, Node, and Agent fit together</summary>

```text
Browser workbench
       │  HTTP(S) / WebSocket: sign-in, authorization, control
       ▼
Your Server
       ▲  Node-initiated outbound connection
       │
Your Windows / Linux / macOS Node
       ├── Real Workspaces · Files · Git · Terminal
       └── MAR Agent · Codex · Claude Code · OpenCode
```

Server handles identity, authorization, and controlled relay. Node owns execution and Workspace storage. Ordinary Workspace files and terminals may use a Server-authorized direct data channel. [Components and data boundaries](docs/help/en-US/concepts/architecture.md).

</details>

## Community and Enterprise

There is one source tree, build, and deployment baseline. Activation changes the available Enterprise capabilities, not the application you install.

| Capability                                                                  | Community           | Enterprise activation              |
| --------------------------------------------------------------------------- | ------------------- | ---------------------------------- |
| Workspace sessions, files, Git, terminals, and personal configuration       | Available           | Available                          |
| Organizations, multi-user administration, roles, and shared-resource grants | Requires activation | Available within the license scope |
| Enterprise SSO and operation auditing                                       | Requires activation | Available within the license scope |

In formal deployments, both states require a valid real host UUID. The [npm Quick Start](docs/help/en-US/getting-started/npm-quick-start.md) defaults to Community; Linux uses machine-id and supports administrator API activation without Web activation controls, while Windows remains fixed Community. Enterprise license expiry retains management-freeze behavior; it does not delete user data or reset the installation to a new Community state. [Activation and license management](docs/help/en-US/administration/license.md).

## Develop and contribute

This is a maintainer-led, AI-assisted project. Problem reports and feature proposals are preferred; PRs may inform a maintainer implementation rather than be merged directly. See [how and why contributions are handled](CONTRIBUTING.md), including local setup and verification.

## Help and contact

- Usage and troubleshooting: [public help](docs/help/en-US/getting-started/overview.md).
- Deployment and product support: **achaosxyz@gmail.com**. Do not send passwords, tokens, private keys, or unredacted logs.
- EE author and licensing contact: **aCHAOS (achaosxyz@gmail.com)**.

## License

The independent public core is licensed under [Apache-2.0](LICENSE). EE and product composition use [MyAgentRoam Enterprise Source-Available License 1.0](ee/LICENSE) (`MAR-ESAL-1.0`), not an OSI-approved open-source license. See [LICENSING.md](LICENSING.md) for the exact boundary and [NOTICE](NOTICE) for attribution.

Community features are free for internal use, including a company's own commercial work. Enterprise activation does **not** grant redistribution, resale, third-party hosting, SaaS/API service, OEM, white-label, or bundled-delivery rights for the EE-containing product. Independently licensed core and third-party components retain their own rights and terms.

The `@myagentroam/binaries` package used by Node includes Universal Ctags under GPL-2.0-or-later. Its license texts, notices, and corresponding source are included under `vendor/ctags/` in that package; also review the third-party notices accompanying your release.
