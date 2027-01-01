---
title: Manage Nodes with marctl
lastUpdated: 2027-01-01
---

# Manage Nodes with marctl

`marctl` is a Node CLI available in both the Community and Enterprise editions. It can list Nodes you can access, open a terminal, run a command, copy files, forward a port, or operate a remote desktop. Server authorization controls access, so Nodes do not need to expose an SSH port. `ssh` is a command name, **not the system SSH protocol**.

MAR terminals in **Work**, Agent Runs in a Workspace, and their local MCP subprocesses automatically include these commands in `PATH`. Scripts can check `MAR_NODE_CONTEXT=1` to identify a MAR-launched process and `MAR_USERNAME` for the MAR account username (not a nickname or OS account). Scheduled tasks use the task owner's username. If there is no trusted execution identity, this variable is empty; it is not inherited from the Node service account. These variables provide context only: they do not grant Node access or change hosted-conversation sandboxing.

## Work across Workspaces

In a Workspace, run `marctl agents list` directly. Enable **Agent Collaboration** in a regular Chat; it is available by default for the personal assistant. Chat has no current Workspace. Specify both IDs in Chat or when targeting another Workspace. Start with these read-only commands to verify names, IDs and connectivity. Replace `N`, `W` and `S` with the Node, Workspace and Session IDs.

```sh
marctl workspaces
marctl agents list --node N --workspace W
marctl agents show S --node N --workspace W
marctl agents schedule list --node N --workspace W
```

The targeted list defaults to active Sessions. Add `--all` to include idle Sessions and use `--cursor` for another page. To find a Session without knowing its Workspace, use `marctl agents list --all --query TITLE`. Check progress with `marctl overview`, `marctl runs list --attention` or `marctl notifications list --unread`. These queries do not subscribe you to global events.

`schedule` manages the selected Workspace’s tasks, not the current Chat’s automations. Choose an existing or new Session when creating a task. Scheduled runs keep their own restrictions. Starting a Session across Workspaces requires `--runner` and creates an independent Session. Omit the address for operations within your Agent’s own Workspace.

**Sending a message can interrupt ongoing work.** For a separate result, queue the message and request one completion notification in the originating Session. Replace `ID` with a unique input ID and keep it for verification. Ordinary terminals cannot receive callbacks.

```sh
marctl agents send S --node N --workspace W --queue --wake --client-message-id ID -m "Check the build results"
marctl agents history S --node N --workspace W --input ID
```

**No confirmation after a cross-Workspace write?** Use the returned `recovery` arguments from the same account and source. For a missing `start` receipt, run `marctl agents history --node N --workspace W --runner NAME --input ID` with the original `--runner` value and `clientMessageId`. This also works with `--wake`. For `send`, use the Session ID as shown above. `accepted: true` confirms acceptance only. Check `status` for progress. `edited: true` means the input changed. `UNKNOWN` means the result is still uncertain, for example after a Node restart. Check the original work or ask the recipient; do not resend, change IDs or switch targets.

Acceptance is not completion. To follow work already in progress, run `marctl agents view S --node N --workspace W`. If the top-level `activeTurnId` is `null`, there is no current turn to watch. Otherwise, replace `T` with that value in `marctl subscribe --node N --workspace W --session S --turn T`. Only `bound: true` confirms a watch. If the turn has already ended, read the returned result or run `marctl agents history S --node N --workspace W --turn T` with the original turn ID, not a newer one.

Inspect watches with `marctl subscriptions`. Use the subscription ID in `marctl unsubscribe --subscription ID` to cancel only the watch. Synchronous `wait` does not subscribe. If the outcome is uncertain, verify the original input or use `history --turn T` instead of resending. Inspect the exact request with `approval show` before making an explicitly authorized decision. Use `view --questions` to inspect pending questions and `question answer --help` for the answer format.

Workspace access does not grant Node use. Check `canUseNode` in `marctl nodes --json`. Remote desktop access also requires Computer Use on the target. Screenshots downloaded by `marctl computer N .` in Chat stay in the Chat sandbox. Local port forwarding is unavailable there. Copy one file at a time using absolute remote paths.

## Load Agent guidance on demand

In MAR-managed Workspaces, MAR Agent can use the built-in `marctl` Skill. Codex, Claude Code, and OpenCode can load the same guide with the built-in `mar_cli` MCP tool `load_guide`. Whether a client displays server instructions depends on the Agent.

Loading the guide returns instructions only; it does not run commands or grant permissions. The Agent still runs `marctl` through its shell tool. Use local `help` when you need command options. Reuse guidance already loaded in the current context.

## Check command help

```text
marctl help
marctl help ssh
marctl ssh --help
marnodes --help
marssh --help
marscp --help
```

Each command also supports `-h`. Help needs no configuration or Server connection. Use `marctl help` to browse commands, or `marctl help ssh` / `marctl ssh --help` for one operation. `marnodes`, `marssh`, and `marscp` are separate entrypoints for the corresponding commands, and each shows only its own usage. Note: `--help` in `marssh <node> tool --help` is passed to the remote command; `marscp --` ends option parsing but still matches remote filename patterns.

## Check the CLI version

```text
marctl version
marctl --version
marnodes --version
marssh --version
marscp --version
```

Each command also supports `-V`. It prints the locally installed Node package version, not the Server version; no configuration, authorization, or Server connection is needed. Use `marctl help version` or `marctl version --help` for details. In `marssh <node> --version`, the option is passed to the remote command and does not show the local CLI version.

## Execution-context authorization

Use `marctl` only in MAR-managed execution contexts. In a terminal in **Work** or an Agent Run started by a user in a Workspace, it uses that user's Node permissions; scheduled tasks use the task owner's permissions. No key, environment file, or manually configured authorization variables are needed.

The Server checks the credential, account, login session (when applicable), and current permissions on every request. Credentials expire **24 hours after issue** and are not renewed automatically. After expiry, reopen the terminal in **Work** or submit new authorized input. Continuing a Goal or making tool calls does not extend the credential. Ordinary OS terminals and external scripts cannot access Nodes independently. Administrator keys, home-directory configuration files, and `--env-file` are not supported. Do not copy, store, or share credentials from a MAR execution context.

Credentials are signed by the Server. An ordinary Server restart does not invalidate an unexpired credential or extend its lifetime; permissions are checked again after reconnection. Update the Server and Node together; the CLI is bundled with Node. If an upgrade changes the credential format, credentials in old terminals cannot be converted. After the first upgrade, reopen the terminal in **Work** or submit new authorized input.

<a id="coordinate-workspace-sessions"></a>

## Work with Sessions in a Workspace

In a Workspace terminal or Agent Run, omit the Session ID for `show/view/config/history/graph/rename/prompt` to use the current Session. An explicit ID takes precedence. Without a current Session, the command fails rather than guessing. Without an explicit target or `--all`, `list` queries the current Workspace.

Specify the target Session for `send`, `goal`, `stop`, and `approval decide`. Without `--run`, `wait` can omit the target to wait for the current Session’s direct children. Specify a Session ID to wait for that Session alone. To wait for a particular Run, use `wait <session-id> --run <run-id> --timeout 30s`.

Use `marctl agents rename [<session-id>] --title 'fixer#42 Updated title' --json` to rename a Session. The trimmed title must be nonempty and at most 160 characters. There is no parent-tree restriction. Renaming uses the Web title-update flow without starting or interrupting execution. Use `agents current --json` to read the current title.

`view [<session-id>] --json` returns the Session status, current Goal, and a limited recent-activity summary—not the full history. Read history with `history [<session-id>] --cursor <cursor> --limit <1..100> --json`; omit `--cursor` for the first page. For programmatic use, assistant message text in `history --json` is at `payload.text` for items whose `kind` is `assistant_message`.

Use `marctl agents config <session-id> --model-id <id> --effort high --json` to switch an existing Session's model and reasoning effort. Either option can be set alone; omitted fields and permissions stay unchanged. Use `--effort ""` for the Agent's native default. Configuration applies through the existing subsequent execution flow without restarting active execution. `agents start` also accepts `--effort`.

Both `agents start` and `agents config` select a model with `--model-id <id>`, using an ID from the target Agent configuration's `models[].id`. For MAR Agent this is the internal configuration ID, not the display name or upstream model ID. Requests and Session summaries use `modelId`; the old `--model` option and request field `model` are rejected.

Tasks dispatched with `start`, `send`, or `goal set` do not send automatic notifications, avoiding repeated alerts. Status and history remain available. Later user input restores normal notification rules. Explicit, authorized notifications are unaffected.

`agents` defaults to the current Node and Workspace. To select another Workspace, provide both `--node` and `--workspace`. Knowing a Session ID, cursor or address does not grant access. If there is no current Session, supply its ID.

Session listing, ID lookup, and `list --query <title-fragment>` search only Sessions registered or cached on the selected Node; they do not scan native Agent histories. MAR-created Sessions are registered automatically. Discover external Sessions in **Work** first. These reads do not start or resume work. Results are limited; `truncated` means more matches exist, and the default list does not support pagination. For an invalid ID, `SESSION_NOT_FOUND` details may suggest up to three similar IDs and names from the same Workspace, but will not choose one or retry for you. A failed `wait` JSON error includes the target Session, failure stage, and available diagnostics.

`list` accepts `--scope tree|active`, `--query <title-fragment>`, and `--limit <1..100>`. With a current Session, the default is its collaboration tree, including idle Sessions. A standalone terminal defaults to running or sleeping Sessions; choosing `tree` requires a current Session. Title search ignores surrounding spaces and case and normalizes compatibility characters such as full-width letters. The default limit is 10 (maximum 100); active Sessions appear first, then the rest by recent activity. `truncated` means there are more matches; the default list does not support pagination. `show` returns a compact Session summary: status, model, effort, queued-message count, latest message, up to three recent tools, and pending-approval summaries. Use `history`, `goal`, `schedule`, or `graph` for details. Unknown model or effort values are `null`.

Session status is `RUNNING`, `IDLE`, or `SLEEPING`. `SLEEPING` means the current task is actually waiting in the foreground. Tool `state` continues to use values such as `IN_PROGRESS` and `COMPLETED`. Recent activity is a summary: up to 100 Unicode characters, tool names up to 128, and the latest message up to 300. `truncated` means content was shortened; use `history` for the full record.

## Search Session history

Choose one example at a time. Replace `<session-id>` with an authorized session ID and `<ref>` with the message reference returned by search. Keep the quotes.

```bash
marctl agents search 'Node Connection' --json
marctl agents search 'Node Connection' --session '<session-id>' --json
marctl agents search 'Node Connection' --all --json
marctl agents search --all --json -- --help
marctl agents history '<session-id>' --message-ref '<ref>' --json
marctl agents history '<session-id>' --message-ref '<ref>' --query='Node Connection' --json
```

Search defaults to the current Session. Use `--session` to select one Session or `--all` to search known Sessions in the authorized Workspace, including children. Without a current Session, specify the scope. Search uses the same authorization as `agents history`. The default is 20 hits; `--limit` accepts 1–100. `partial` means the search was incomplete; `truncated` means some results were omitted or the output limit stopped the search.

Open a hit using its `sessionId` and `messageRef`. If the hit contains `segmentId` and `itemId` instead, use `--segment-id <id> --item-id <id>`. This returns the hit and nearby public messages; ordinary history pagination is unchanged.

An anchored read returns at most 4,000 UTF-16 code units per message. To view context near a match in a long message, pass the original search term with `--query`. `queryMatched: false` means the current text did not contain it, so the result starts at the beginning. `truncated` means some message text is still omitted.

To link evidence in a Workspace reply, run `marctl agents search 'Node Connection' --all --cite 1 --json`. Place the returned `reference` object in a [`mar-session` reference card](../workbench/conversation.md#session-reference-cards). `--cite 1` selects the first hit in this search, or the first public message on a history page. Check the selection: results can move. If `reference` is `null`, check `available` for the number of hits returned. When `partial` is `true`, the search was incomplete and the message may still exist. For an exact message, use `--cite anchor` with either anchor format above. Add `--query` to check the original message. If `queryMatched` is `false`, reread the message before citing it. For the Session alone use `marctl agents history S --cite session`. Add `--node N --workspace W` for a different Workspace. No excerpt is attached by default. Add `--excerpt` to a search only if it is safe to retain the snippet in the reply.

## Automations

Use `marctl agents schedule` to manage scheduled tasks in the current or explicitly selected authorized Workspace. `list` shows all Workspace tasks by default and returns `tasks[]` and `nextCursor`. Use `--current` to list only the current Session's tasks, or `--session <session-id>` to choose a Session. These options cannot be combined; `--current` requires a current Session. Keep the same filter with `--cursor` when reading the next page. `get`, `update`, and `runs` require a task ID (`--task <task-id>`), not a Session ID. `runs` uses `--page` and returns trigger times, outcomes, and available run references—not the task prompt.

`create` always adds a task and never overwrites an existing one. It targets the current Session by default. Use `--session <session-id>` to select another Session in the same Workspace. To start a new Session for each trigger, use `--new-session --runner <runner>`, choose either `--model-id <id>` or `--default-model`, and optionally set `--effort <value>`. If there is no current Session, specify the target.

When you ask an Agent to create a task such as “check the build at 18:00,” it schedules a one-time task unless you ask for a repeat. If the Node time zone is known and the date is unambiguous, it selects the next 18:00. Otherwise, it asks only for the missing date or time-zone detail. The receipt shows the next trigger and time zone. When changing one time on an existing task, other times and recurrence stay unchanged unless you request a change.

Use the `taskId` from the creation receipt or list as `TASK_ID`, and the current `revision` from the task detail as `REVISION`:

```sh
marctl agents automation list --current --limit 20 --json
marctl agents automation create --name 'Build review' --triggers-file triggers.json -m 'Check build results' --json
marctl agents automation get --task "$TASK_ID" --json
marctl agents automation update --task "$TASK_ID" --expected-revision "$REVISION" --message-file task.txt --json
marctl agents automation runs --task "$TASK_ID" --page 1 --json
```

`--triggers-file` must contain a UTF-8 JSON array, not a Cron expression. For `hourly`, provide a non-empty `minutes` array of integers from 0 to 59 and omit `time`; other rules each use one `HH:mm` time. New tasks use the Node time zone; updates keep the saved time zone. A `once` trigger requires a specific future date; the CLI will not guess one. This example runs hourly at :15 and :45:

```json
[
  { "kind": "once", "date": "2030-03-21", "time": "14:30" },
  { "kind": "hourly", "minutes": [15, 45] },
  { "kind": "daily", "time": "10:00" },
  { "kind": "weekly", "time": "09:00", "weekdays": [1, 2, 3, 4, 5] },
  { "kind": "monthly", "time": "09:00", "monthDays": [1, 15] }
]
```

`weekly.weekdays` uses 0 (Sunday) through 6 (Saturday); `monthly.monthDays` uses 1–31. A day that does not exist in a month will not trigger. On update, `--triggers-file` replaces the whole schedule; omit it to keep the current schedule. Provide a task prompt of up to 20,000 characters with `-m` or `--message-file`. Either file option can read stdin using `-`, but only one may read stdin in a command.

An update must change at least one of the name, schedule, or task prompt. Your own task updates immediately. Updating someone else's returns `proposalId` and `baseRevision`; an authorized Workspace member must resolve the proposal on the web. Once accepted, that member becomes the owner and future runs use their identity. Re-read after a revision conflict. If a write result is unknown, inspect the task before retrying. Use the [Automations page](../workbench/sessions.md#automations) to pause, resume, delete, or resolve proposals; these actions are not available in the CLI.

## Persistent instructions and approvals

Use `prompt get/set/clear` to read, set, or clear persistent instructions for an existing regular Workspace Session. Omit the ID to use the current Session. For `set`, use `-m` or `--message-file` (including stdin); blank text does not clear the instructions. Changes do not affect the title, permissions, or active work. They apply to future work, including queued messages when they start, and do not erase the Agent's existing history.

The `show` field `pendingApprovals` lists summaries of approval requests for the active Run: `runId`, `approvalId`, `name`, `summary`, and `truncated`. `pendingApprovalsTruncated` means the list is incomplete; use `history` for the full record. Raw tool inputs are not included. Add `--until approval` to a Run-specific wait with a positive timeout. The command returns early with `stopReason: APPROVAL_REQUIRED` and the summaries when approval is needed, without stopping the task. If the task has already ended, its final state takes precedence. Older Nodes that do not support this option return an explicit error.

**Check the target Session, the pending operation, and your permissions first.** A collaboration message does not grant approval authority. Both commands require the Session ID, approval ID, and a decision (`approve` or `reject`). Only one takes a Run ID:

- `send <session-id> --approval <approval-id> --decision approve`: Node finds the Run from the pending request. Do not pass `--run`.
- `approval decide <session-id> --run <run-id> --approval <approval-id> --decision approve`: supply the root Run ID with `--run`.

To reject the request, replace `approve` with `reject`. A successful receipt confirms that the decision was accepted, not that the task is complete; continue checking or wait for its result. Expired, duplicate, or mismatched requests are rejected. If a network interruption leaves the result unclear, check state or history before retrying. A missing request does not mean it was approved.

```text
marctl help agents
marctl agents current --json
marctl agents list --limit 20 --json
marctl agents list --query fixer#42 --json
marctl agents list --scope active --limit 20 --json
marctl agents graph <session-id> --limit 100 --json
marctl agents start --runner codex --title 'fixer#42 Handle empty totals' --message-file task.txt --json
marctl agents show <session-id> --json
marctl agents history <session-id> --limit 10 --json
marctl agents send <session-id> -m 'Additional context: focus on the resume path.' --json
marctl agents send <session-id> --queue -m 'After the current task, review the final diff.' --json
marctl agents send <session-id> --approval <approval-id> --decision approve --json
marctl agents wait <session-id> --run <run-id> --timeout 30s --json
marctl agents prompt get <session-id> --json
marctl agents prompt set <session-id> --message-file instructions.txt --json
marctl agents prompt clear <session-id> --json
marctl agents wait <session-id> --run <run-id> --until approval --timeout 5m --json
marctl agents approval decide <session-id> --run <run-id> --approval <approval-id> --decision approve --json
marctl agents wait <session-id> --timeout 0ms --json
marctl agents stop <session-id> --json
marctl agents goal get <session-id> --json
marctl agents goal set <session-id> --message-file objective.txt --json
marctl agents goal set <session-id> -m 'Finish the review and verify the fix' --json
marctl agents goal clear <session-id> --json
```

For `start`, `send`, and `goal set`, use `-m` / `--message` for inline text, or `--message-file` for a UTF-8 file or stdin. These options cannot be combined. File paths in a message must refer to resources the target is authorized to access; files are not uploaded from the CLI computer. `goal set` does not accept the reserved value `--clear`; use `goal clear` to remove a Goal.

`start` creates a Session in the current Workspace and sends its first message. Supported Agents are `mar-agent`, `codex`, `claude-code`, and `opencode`, subject to their capabilities. When called from an Agent, omitting `--runner` uses the caller's Agent type. From a terminal, specify `--runner` or `--parent`; if `--runner` is omitted, the parent Session supplies the Agent type. Omit `--model-id` to use the target Agent's default model. Independent peer Sessions require an authorized, enabled conversation model; child Sessions also require a model that supports Subagents. Creating a Session does not change the model, effort, or permissions saved for the Web Composer. `--message-file -` reads UTF-8 stdin. Save the returned Agent ID; titles are not unique identifiers.

When run from an Agent Session, `start` creates a direct child by default. Use `--relation peer` for an independent Session; it does not automatically report back. From a terminal, `--parent` creates a child; without it, a separate root Session is created. Explicit `--relation child` requires `--parent`, and `--relation peer` cannot be combined with `--parent`. Older Nodes that do not support independent Sessions reject the request rather than creating a child.

`list --scope tree` lists the collaboration tree containing the current Session. `graph <session-id>` lists a Session and its descendants, up to 100 by default; `--limit` accepts 1–100. Results contain `rootSessionId`, `nodes`, and `truncated`; only Node-known Sessions are included, not native Agent histories. Parent-child relationships cannot be changed and do not grant permissions or define task ownership or dependencies. Deleting a parent also deletes its descendants, but not independent Sessions. Relationships are never inferred from messages or titles.

Create Sessions as needed. Titles such as `fixer#<task-id> <description>` and `reviewer#<task-or-change-id> <description>` can help identify their purpose. Put the role, scope, and acceptance criteria in the first message; use `prompt` for instructions that should persist. A target Session does not need to load the guide to receive collaboration messages.

When a message is provided, `send` defaults to `--steer`: new input may return a wait early without stopping the background task, and Node may interrupt the current Agent execution to deliver it. Use `--queue` to defer a message until current work and earlier queued messages finish; if a Goal is active, it must also finish first. An explicit stop still takes effect. Goal updates and approval decisions are not message delivery. Conflicting, repeated, or obsolete options are rejected before input is read or a request is sent. `start` and `send` generate a `clientMessageId` by default or accept `--client-message-id`. Receipts report acceptance and delivery in `message.status` and `message.result`; acceptance does not mean the message was processed. If delivery is uncertain, inspect history before retrying. Match a queued message with `queueItemId` or `clientMessageId`.

`send <session-id> --approval <approval-id> --decision approve|reject` can decide an approval alone or with a message or Goal update. Node verifies the approval and target Session. An approval-only decision does not start a model request.

While child Agents work, continue non-overlapping tasks and avoid duplicate delegation. Wait when a result is needed to continue or finish. Communicate blockers, scope conflicts, and decisions promptly.

The first message from `start` and messages from `send` inside an Agent Session are labeled `From {name}` in history and the queue, using the name captured at send time. The tooltip identifies the source as a Session and shows its ID. Web-share visitor messages use the same `From {name}` title, with a tooltip identifying a Web share; ordinary user messages and original author messages on shared pages keep their existing titles. Direct terminal user input does not impersonate a Session source. The internal origin marker is not shown in the message text.

Without `--run`, `wait` defaults to waiting 30 seconds for direct children if no target is specified. Explicit targets are returned in an `agents` array. `--timeout 0ms` reads the current state without waiting; positive values set the wait duration. `stop <session-id>` stops current work and clears its Goal; it also clears the Goal when the Session is idle. `wait --run` waits for a specific Run or approval. A timeout may include the latest `progress` summary. Neither timeout nor canceling a wait stops the task. Verify artifacts and tests even after a successful Run. A child finishing does not automatically wake its parent; check or wait for the result.

`view` returns state, Goal, and bounded recent activity without Run or Execution IDs.

The parent automatically receives public updates from direct children. Sending to another Session does not subscribe to its updates; `wait` listens only while that command runs.

Sessions in one Workspace share files and the Git index; `marctl` does not create isolated worktrees. Commits, pushes, PRs, merges, and external messages still require applicable authorization. If a change's result is unclear, save its correlation ID and check state or history before retrying. Receipts and active Runs held in memory may not survive a restart.

`--json` emits one result/error object with stable English keys and codes. Exit codes: 1 failure, 2 invalid input, 3 authorization, 4 unsupported capability, 5 timeout, 6 unknown outcome, 130 cancelled wait or search.

## List Nodes and run commands

In a Workspace, you can ask the Agent directly: “On the MAR Node dev, check the build number in build.txt and bring the reports directory back to this Workspace.” Replace `dev` with the exact Node name or ID. To do this yourself, start with `marnodes` and confirm the platform and online status.

The examples below show command syntax. Replace placeholders with actual IDs, names, or paths; do not type the angle brackets or `|`. **Copying overwrites an existing destination file.** Check the target and back up any files you need before using `scp` or `marscp`.

```text
marctl nodes
marnodes
marctl ssh <node-id>
marctl ssh <node-name>
marssh <node-id|node-name>
marctl ssh <node-id> uname -a
marscp ./artifact.bin <node-id|node-name>:///absolute/path/artifact.bin
marscp ./artifact.bin <node-id|node-name>:///existing/directory/
marscp <node-id|node-name>:///absolute/path/artifact.bin ./
marscp <node-id|node-name>:///absolute/path/artifact.bin ./artifact.bin
marctl scp linux:///absolute/path/artifact.bin windows://C:\absolute\path\artifact.bin
```

`nodes` lists only Nodes the current account may use for terminals, with their IDs, names, online status, and platform. `ssh` accepts a Node ID or a unique exact name among accessible Nodes. Duplicate names (including offline Nodes) require an ID; an ID takes precedence over a matching name. Without a command, it opens an interactive terminal. With a command, it sends it to the remote shell and returns the actual exit code. The command is limited to 64 KiB of UTF-8; the target system may impose a lower limit. An argument beginning with `-` after the Node name is part of the remote command; no extra `--` is needed. System SSH options for forcing a TTY (`-t`), account, port, or identity are unsupported, and `marctl` does not elevate privileges. Do not put secrets in commands.

Both interactive shells and single commands use your personal environment variables and applicable organization and Node variables. Git selects your credentials by remote address. Changing directories does not load workspace variables or change Git policy. Reconnect after updating settings. Avoid printing credentials or the full environment.

The CLI uses a ready direct connection or the Server relay. It can switch paths before connecting without running the command twice. Both paths require Server authorization, and remote commands always run as the **Node service account**. An Enterprise ADMIN can use their own personal Nodes and organization Nodes, but not another user's personal Node terminal.

If the Server refuses to create a terminal, `marctl ssh` and `marssh` exit with status 255 without retrying. For troubleshooting, keep the error code and any `requestId` or `upstreamRequestId` shown on stderr. If the error response is unstructured or exceeds the size limit, the CLI shows only a generic rejection.

For scripts, put options before the Node name: `marssh -Tn -o BatchMode=yes -o ConnectTimeout=10 dev 'cat build.txt'`. Commands already run without a terminal (`-T`) or a login prompt. `-n` closes standard input; omit it to pipe in a script. The timeout applies to each setup request and attachment, not the running command. Status 255 can also come from the command itself. Check stderr before retrying.

### Copy files and directories

**Check the target first.** Existing files are overwritten one by one, not as a single transaction. A failure can leave a partial directory. Inspect the destination before retrying. In these examples, replace `dev` with an authorized Linux Node. `./` refers to your current local directory.

```bash
marscp -r dev:reports ./
marscp first.txt second.txt dev:inbox/
marscp 'dev:/tmp/*.log' ./
```

The first command creates or updates `./reports`, including nested files. The second sends both files to an existing `inbox` under the service account’s home. The third downloads matching logs. Quote remote patterns so your local shell leaves them intact. Use `*`, `?` or bracket patterns in the last component only. Multiple sources and patterns require an existing directory.

`dev:`, `dev:~/` and `dev:./` refer to the service account’s home. Use `dev:/tmp/file` for an absolute path. With a one-letter Node name, use its ID or `a:///tmp/file` because `a:/tmp/file` is a local drive path. Copies also work between two authorized Nodes.

An existing directory receives the source name. With `-r`, a new target directory can be created under an existing parent. Symlink entries and names invalid on the receiver are rejected. If a directory or pattern selects a filename that is not valid UTF-8, rename that entry on the source before retrying. Existing file permissions are retained unless you use `-p` to copy source permissions and access and modification times. `-q` hides progress (already hidden by default). System SCP connection options are unsupported.

The Node uses its built-in copy process; no remote shell is started. File contents travel over the authorized terminal binary connection, **not** the system SCP protocol. Upgrade CLI, Server, and Node together; there is no fallback to the old transfer method. Each Node service account must have access to its files. Quote local paths containing spaces for your shell. For Windows Node paths, use `C:\\absolute\\path` after `://`. The destination is atomically replaced only after verification. Failures before publication leave the old file intact, though forced termination may leave a temporary file. Once both copy processes exit successfully, the remote terminal ending is not an error. If the command returns nonzero after publication (for example, because final confirmation or cleanup failed), inspect the destination before retrying.

## Forward a TCP port

**Anyone who can reach the listening port can use the target service.** Forwarding does not authenticate clients. Keep the default loopback address unless you intend to share access. Replace `<node-id>` with an authorized Node ID and run only the command for the direction you need.

Run from an authorized terminal in **Work** or Agent execution. Put `-N -L [bind:]port:host:hostport` or `-N -R [bind:]port:host:hostport` before the Node name. Each command forwards one port and does not run a remote shell.

```bash
marctl ssh -N -L 18080:127.0.0.1:8080 '<node-id>'
marctl ssh -N -R 19080:127.0.0.1:8080 '<node-id>'
```

- `-L`: the computer running the CLI listens; the Node connects to the target. The example targets the Node's own `127.0.0.1:8080`.
- `-R`: the Node listens; the computer running the CLI connects to the target. The example targets that computer's own `127.0.0.1:8080`.

The target can be a hostname or IP, resolved by the connecting side. The listener defaults to `127.0.0.1`; specify another local address as needed. `*` or an empty bind address listens on all IPv4 interfaces; `[::]` is the IPv6 wildcard. Put IPv6 literals in brackets, for example `-R '[::]:19080:[::1]:8080'`. Both directions use the same credentials and Node access as `marctl ssh` through the Server relay; no Node configuration is needed.

Press Ctrl+C to stop foreground forwarding. Use `-fN` to run in the background, for example `marctl ssh -fN -L 18080:localhost:8080 <node-id>`. The command prints the PID and exits when the listener is ready. Stop it with a system process tool such as `kill <PID>`. An occupied port fails startup. Revocation or disconnection closes the forward without automatically reconnecting.

## Use a remote desktop

Use `marctl computer <node> <output-directory>` to operate a remote desktop with Cua Driver. It uses the same credentials and Node access as `marctl ssh`; an Agent Run or Node management permission is not required, but Workspace access alone is insufficient. Enable Computer Use in the target Node details. `COMPUTER_USE_DISABLED` means the switch is off. Do not operate the same desktop while automation is active.

The remote desktop operation is owned by the account that starts it, not bound to the login credential used at that time.

```bash
mkdir -p captures
printf '%s\n' '{"code":"return await mar.screenshot();"}' | marctl computer linux ./captures
```

Each line accepts `code` and an optional `timeoutMs`. The CLI waits for the final script result. `yieldMs` is MCP-only; a CLI request that includes it is rejected before execution.

Each JSON line contains JavaScript in `code`. The Node runs it as a QuickJS async function body; use `await` and `return` JSON. Use `mar.screenshot()` for the primary desktop. To capture a window, get it with `cua.getApp({pid, windowId})`, then call `app.getState({include_screenshot:true})`. `cua.call(name, args)` invokes a supported desktop action; `cua.sleep(ms)` waits. The script has no Node.js module, file, or network APIs. Keep stdin open to receive each result and send another script. PNGs are saved to the local output directory and listed in `images`. The desktop is occupied only while a script is being prepared or run, not while waiting for the next request. `DESKTOP_BUSY` means another task is still using the desktop. If the result is unknown, the CLI prints any report it received and exits with `OUTCOME_UNKNOWN` (code 6). Reconnect and inspect the desktop; do not replay the action automatically.
Use `await mar.display(capture)` to select up to four images to download. If none are selected, the last four captures are returned. If a successful script captured no image, a primary-display screenshot is returned. `await mar.save(capture)` returns a temporary path on the target Node; it is deleted when the CLI connection closes. Use paths in `images` to keep local copies.

`COMPUTER_CLEANUP_FAILED` means the script ran, but desktop cleanup failed. Do not run it again.

On Windows, `cua.call('click', {scope: 'desktop', x, y})` clicks at primary-display screenshot coordinates without first switching the foreground window. Use `button: 'right'` to open a context menu, then choose an item using coordinates from a fresh screenshot. The receipt confirms only that the click was sent; observe the desktop to verify the app responded.

## Long-running tasks and disconnects

SSH, SCP, and Computer Use share a connection held by a local background process when they use the same Server, Node, and CLI credential. Each invocation opens its own stream, using Direct if ready or Relay otherwise. Exiting does not keep a shell or desktop lease alive. The connection closes after 10 minutes without an active operation.

To troubleshoot a connection, put `--no-reuse` before the Node or first file endpoint. For example: `marssh --no-reuse <node> uname -a`, `marscp --no-reuse ./artifact.bin <node>:///tmp/artifact.bin`, or `marctl computer --no-reuse <node> ./screenshots`. This bypasses the pool for the current invocation only. It does not close existing connections or disable Direct.

The Server relay has no fixed transfer-rate limit, but a slow network may delay results. If relay buffering exceeds its limit, the affected transfer stops with an error rather than silently dropping data; other terminal connections remain available. A normal disconnect after a successful command is not reported as a copy failure.

Connection setup has a timeout, but an attached command has no total runtime or output-idle timeout; keep the connection open to wait for a long-running task. Exiting the CLI or losing the connection irrecoverably closes the terminal it created. The CLI does not manage persistent background tasks; Node retains a detached terminal for at most 60 minutes. Use a separately managed task for work that must continue after a disconnect.
