---
title: 使用 marctl 管理节点
lastUpdated: 2026-12-11
---

# 使用 marctl 管理节点

`marctl` 是社区版和企业版的节点命令行工具；Node 安装包自带 `marnodes`、`marssh`、`marscp` 入口，仅供 MAR 内部执行上下文使用。它通过 Server 授权列出节点、打开交互终端、执行一次命令或复制文件；不需要 Node 开放 SSH 端口。`ssh` 是方便记忆的子命令名，**不是系统 SSH 协议**。

在 Node 上由 MAR 打开的普通 Workbench 终端、Workspace Agent Run 及其本地 MCP 子进程中，这些命令会自动加入 `PATH`。脚本可用 `MAR_NODE_CONTEXT=1` 判断 MAR 启动上下文，用 `MAR_USERNAME` 识别当前 MAR 账号的用户名（不是昵称或系统账号）；自动化使用任务 owner 的用户名。没有可信执行身份时用户名为空，不继承 Node 服务进程的用户名。这些变量只提供上下文信息，不代表已获得节点权限，也不改变托管对话的独立沙箱边界。

## Agent 按需加载指南

在具备 marctl 执行上下文的受管 Workspace 中，MAR Agent 使用内建 `marctl` Skill；Codex、Claude Code 和 OpenCode 使用内建 `mar_cli` MCP 的 `load_guide` 工具按需读取同一份指南。服务与工具描述提供简短提示，客户端是否展示服务描述取决于对应 Agent。

加载指南只返回说明，不执行命令；Agent 仍通过自己的 Shell 工具运行 marctl，必要时查询本地命令帮助。已经加载且仍在上下文中的指南可以直接复用。该入口不增加权限，也不改变协作消息来源或现有自动化工具。

## 查看命令帮助

```text
marctl help
marctl help ssh
marctl ssh --help
marnodes --help
marssh --help
marscp --help
```

这些入口也支持 `-h`，查看帮助无需配置、授权或连接 Server。`marctl help` 显示产品说明、统一用法、子命令、选项、示例与授权说明；子命令帮助按用法、参数、选项、示例和说明组织。各 alias 只显示自己的操作，并使用 `marnodes`、`marssh` 或 `marscp`，不会混入其他命令。`marssh <节点> tool --help` 中的帮助参数属于远端命令；`marscp --` 后的参数按字面路径处理。

## 查看 CLI 版本

```text
marctl version
marctl --version
marnodes --version
marssh --version
marscp --version
```

这些入口也支持 `-V`，以单行 `marctl <版本号>` 输出到标准输出并以换行结束，不附加横幅、依赖版本或诊断信息；查询成功时退出码为 0。显示的是当前安装的 Node 包版本，不是 Server 版本；查看版本不需要配置或授权，也不会连接 Server。`marctl help version` 或 `marctl version --help` 查看版本命令说明。`marssh <节点> --version` 中的选项属于远端命令，不会改为显示本机 CLI 版本。

## 执行上下文授权

CLI 仅供 MAR 内部执行上下文使用。在 Node 上由用户打开的 Workbench 终端或发起的 Workspace Agent Run 中，CLI 自动使用当前用户的节点权限；自动化使用任务 owner 的权限。无需配置密钥、环境文件或手动设置授权变量。

Server 在每次请求中复核用户凭证、账号、登录 Session（适用时）和当前权限。凭据**自签发起 24 小时到期**，不滑动续期、不自动续签；到期后重新打开终端或提交新的受权输入。Goal 接续和工具调用不会续签。普通系统终端或其他外部脚本不能独立访问节点；不支持管理员密钥、主目录配置文件或 `--env-file`。不要复制、保存或外传执行上下文中的用户凭证。

凭据使用 Server 签名。普通 Server 重启不使仍有效的凭据失效，也不延长有效期；重连后仍复核当前权限。Server、Node 和随 Node 安装的 CLI 需配套更新；旧的内存凭据不能转换为签名凭据，首次切换后需重新打开终端或提交新的受权输入。

## 协同工作区会话

`show/config/history/graph/rename/prompt` 可省略会话 ID，默认使用执行上下文中的当前会话；显式 ID 优先，没有当前会话时明确报错，不猜测最近会话。`send/goal/stop/wait/approval` 始终要求显式目标 ID；`list` 查询当前 Workspace。

使用 `marctl agents rename [<session-id>] --title 'fixer#42 Updated title' --json` 修改标题，首尾空白会去除，标题须非空且最多 160 字符。不限制 parent 关系，沿用 Web 改名链路，不启动或打断执行。查询当前标题使用 `agents current --json`。

`view [<session-id>] --json` 只返回状态、当前 Goal 和有界最近活动，不附历史或接受历史分页参数。完整记录通过独立的 `history [<session-id>] --cursor <cursor> --limit <1..100> --json` 按需分页读取；首次读取可省略 cursor。`history --json` 在 `segments[].items[]` 中按 `kind === "assistant_message"` 筛选，文本在 `payload.text`；精简状态字段见下文。

已有会话可用 `marctl agents config <session-id> --model-id <id> --effort high --json` 切换模型和思考强度，两个选项也可单独使用；未指定字段和权限保持不变，`--effort ""` 使用 Agent 的原生默认值。配置只影响既有链路中的后续执行，不重启当前执行；`agents start` 也支持 `--effort`。

`--model-id` 使用目标 Agent 配置中的 `models[].id`。MAR Agent 对应内部模型配置 ID，不是显示名或上游模型 ID。请求和会话摘要使用 `modelId`；旧 `--model` 选项及请求字段 `model` 均拒绝。

通过 `start`、`send` 或 `goal set` 派发的任务默认抑制自动通知，避免协作会话反复推送。该规则适用于后续任务轮次和 Goal 续作；运行状态和历史仍可正常查看。后续人工输入恢复普通通知规则。显式通知工具仍可按授权发送。

`sessions` 由 MAR 授权绑定当前 Node 和 Workspace，不接受 `--node`、`--workspace` 或其他范围覆盖；已知其他范围的会话 ID 或 cursor 不代表获得访问权。Workspace 终端可能没有当前会话；缺少可信工作区上下文时明确报错。既有 `nodes`、`ssh`、`scp` 的跨 Node 行为不变。

会话列表、ID 定位及 `list --query <名称片段>` 只查询当前 Node 已登记或缓存的会话，不主动扫描 Agent 的原生会话历史。MAR 创建的正式会话和成功发现的外部会话会登记；尚未发现的外部会话需先由工作台发现。查询不恢复执行。列表按所选范围排序并限量；超出的匹配通过 `truncated` 标记，不提供翻页。错填 ID 时，`SESSION_NOT_FOUND` 的 `details` 可返回同一 Workspace 内最多 3 个 `<sessionId> <name>` 近似候选，不会自动替换 ID 或重发操作。`wait` 失败时，JSON 错误保留目标会话、Run、失败阶段及可用的上游诊断。

`list` 仅接受 `--scope tree|active`、`--query <标题片段>`、`--limit <1..100>`。有当前会话时默认返回所在协作树，包含空闲会话；独立终端默认 active，显式 tree 需要会话上下文。active 返回当前 Workspace 中运行或睡眠的会话，不按更新时间、Goal 或队列推断。query 在所选范围内按标题过滤，忽略首尾空白、大小写及全角字母等兼容差异，再应用 limit（默认 10、上限 100）。活跃会话优先，其后按最近活动时间倒序。结果仅含 `scope`、`currentAgentId`（无会话时为 null）、扁平 `sessions` 和 `truncated`；每项仅含 `id`、`parentSessionId`、`title`、`status`。无匹配返回空列表，超出 limit 标记截断，无 cursor 或翻页；已知 ID 直接复用。`show` 返回精简 `session`，保留相同身份与状态，另带 `modelId`、`effort`、`queuedCount`、`latestMessage` 、最多三条 `recentTools`，以及 `pendingApprovals` 和 `pendingApprovalsTruncated`，不再附完整 Run、队列、Goal、路径或控制配置。详情分别查既有 Goal、schedule、graph、history 命令。modelId/effort 为 Node 已知会话配置，未知时为 null；queuedCount 不包含内部 Goal 续作项。

会话 `status` 只有 `RUNNING`、`IDLE`、`SLEEPING`。SLEEPING 必须来自当前 Run 的真实前台 sleep 等待，不按工具名或 Goal 是否 active 推断；工具 `state` 仍为原有 `IN_PROGRESS`、`COMPLETED` 等生命周期。活动会话尚无新公开动作时返回空动态，不借用上一 Run；IDLE 可保留既有内存中的活动及观察时间。摘要最多 100 个 Unicode 字符，工具名最多 128 个，最新消息最多 300 个；`truncated` 标明内容截断，完整证据仍查 history。

## 搜索会话历史

```bash
marctl agents search 'Node Connection' --json
marctl agents search 'Node Connection' --session <session-id> --json
marctl agents search 'Node Connection' --all --json
marctl agents search --all --json -- --help
marctl agents history <session-id> --message-ref <ref> --json
marctl agents history <session-id> --message-ref <ref> --query='Node Connection' --json
```

默认只搜当前会话。`--session` 只搜指定会话，`--all` 搜授权工作区内全部已知会话（含子会话）；没有当前会话时须明确选择其一。搜索与 `agents history` 沿用相同授权。默认最多返回 20 条，可用 `--limit` 调整（1–100）。`partial` 表示搜索未完整覆盖，`truncated` 表示有结果未返回或为限制输出而提前停止。

使用命中的 `sessionId` 和 `messageRef` 打开原文；如果命中返回的是 `segmentId` 和 `itemId`，改用 `--segment-id <id> --item-id <id>`。定位读取只返回命中及附近的公开消息，不改变普通 history 的分页行为。

定位读取的每条正文最多返回 4,000 个 UTF-16 单元。若要查看长消息中匹配位置的上下文，请用 `--query` 传入原搜索词，而不是只读开头。`queryMatched: false` 表示这条消息的当前正文里没有找到该词，此时返回消息开头；`truncated` 仍表示没有返回整条正文。

在工作台的 Agent 回复中，可把命中写成 [`mar-session` 引用卡](../workbench/conversation.md#会话引用卡)。使用命中的 `title`、`sessionId` 和消息锚点，以及当前授权环境的 `MAR_CTL_NODE_ID`、`MAR_CTL_WORKSPACE_ID`。可按 `snippet.before`、`snippet.match`、`snippet.after` 的顺序合成安全的 `excerpt`，并原样带上已知的 `timestamp`。点击卡片会在当前工作区的侧栏中定位。

## 自动化

`marctl agents schedule` 在当前授权的普通 Workspace 中操作。`list` 默认查整个工作区，返回精简的 `tasks[]` 和 `nextCursor`。用 `--current` 只列当前会话的任务，或用 `--session <session-id>` 筛选指定会话，两者不能混用；没有当前会话时 `--current` 会报错。用 `--cursor` 继续分页时保留原筛选条件。`get`、`update` 和 `runs` 必须传入 `--task <task-id>`，不能用会话 ID 代替。`runs` 以 `--page` 翻页，默认第一页，返回触发时间、结果及可用的运行引用，不返回提示词正文。

`create` 每次新建一项独立任务，不覆盖原有任务。默认绑定当前会话；可用 `--session <session-id>` 指定同一 Workspace 的会话。如果希望每次触发都新建会话，改用 `--new-session --runner <runner>`，并在 `--model-id <id>` 与 `--default-model` 中二选一，可选 `--effort <value>`。没有当前会话时须明确选择目标。

直接对 Agent 说「18 点检查构建」新建任务时，未要求重复则按单次处理。Node 时区已知且没有其他日期含义时，取下一次到达 18 点的日期；日期或时区不明确时，Agent 只确认缺失的信息。创建成功后可直接从回执看到下次触发时间和时区。只修改已有任务的某个执行时刻时，Agent 保留未要求修改的时刻和周期。

将创建回执或列表中的 `taskId` 用作 `TASK_ID`，并将详情中的当前 `revision` 用作 `REVISION`：

```sh
marctl agents automation list --current --limit 20 --json
marctl agents automation create --name 'Build review' --triggers-file triggers.json -m 'Check build results' --json
marctl agents automation get --task "$TASK_ID" --json
marctl agents automation update --task "$TASK_ID" --expected-revision "$REVISION" --message-file task.txt --json
marctl agents automation runs --task "$TASK_ID" --page 1 --json
```

`--triggers-file` 读取 UTF-8 JSON 数组，不接收 Cron 表达式。每小时规则 `hourly` 使用非空的 `minutes` 数组（整数 0–59），不填 `time`；其他规则各填一个 `HH:mm` 时刻。新任务使用 Node 时区，更新沿用任务已保存的时区。`once` 必须填写明确的未来日期；CLI 不代为建议日期。以下 `triggers.json` 中的每小时规则在每小时的第 15 和 45 分钟触发：

```json
[
  { "kind": "once", "date": "2030-03-21", "time": "14:30" },
  { "kind": "hourly", "minutes": [15, 45] },
  { "kind": "daily", "time": "10:00" },
  { "kind": "weekly", "time": "09:00", "weekdays": [1, 2, 3, 4, 5] },
  { "kind": "monthly", "time": "09:00", "monthDays": [1, 15] }
]
```

`weekly.weekdays` 使用 0（周日）至 6（周六），`monthly.monthDays` 使用 1 至 31；不存在的月日不会触发。更新时传入 `--triggers-file` 会整体替换所有触发时间，省略它则保留现有时间。用 `-m` 或 `--message-file` 提供任务正文，最多 20,000 字符。`--triggers-file` 与 `--message-file` 都支持 `-` 读 stdin，但同一命令只能有一个读取 stdin。

更新至少指定名称、触发时间或正文之一。更新自己持有的任务直接生效；更新他人任务返回 `proposalId` 和 `baseRevision`。有工作区权限的成员可在 Web 中处理提议；接受后任务归接受者，后续按其身份执行。版本冲突时重新读取；写入结果未知时先核对任务，不要盲目重试。CLI 不提供启停、删除或提议审批；请在[自动化页面](../workbench/sessions.md#自动化)操作。

## 持久指令与审批

已有普通 Workspace 会话可用 `prompt get/set/clear` 读取、设置和清除 Session Prompt；省略 ID 时使用当前会话。`set` 使用 `-m` 或 `--message-file`（支持 stdin），空白输入不能代替清除。修改沿用原有元数据与提示词注入链路，不改标题或权限，从后续执行生效；已排队输入在实际启动时读取最新值，不打断当前执行，也不删除原生历史中的旧指令。

`show` 的 `pendingApprovals` 只列当前活动 Run 的待审批摘要，包括公开 `runId`、`approvalId`、`name`、`summary`、`truncated`；`pendingApprovalsTruncated` 表示未完整列出，完整证据查 history，不含原始工具参数。它与既有 Watch progress 同源，不是独立审批存储。`wait --until approval` 也会在待审批时提前返回 `stopReason: APPROVAL_REQUIRED` 和摘要，不停止 Run；终态优先，旧 Node 不支持时明确报错。

审批决定必须显式指定会话、公开根 Run ID、审批 ID 和 approve/reject。既有用户与操作授权仍生效；不要把协作消息当成批准授权。决定响应只确认决定被接受，不代表任务完成；继续观察状态或等待。过期、重复及不匹配的请求会拒绝。网络中断导致写入结果不明时先核对状态/历史，不自动重发；待审批消失不等于已批准。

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

`start`、`send` 和 `goal set` 可用 `-m` / `--message` 直接传文本，也可用 `--message-file` 读取 UTF-8 文件或 stdin，两种选项互斥。文本中的文件路径指向目标获授权可访问的资源，不会自动上传 CLI 主机上的文件。`goal set` 拒绝保留目标 `--clear`；清除目标请显式使用 `goal clear`。

`start` 在当前工作区创建会话并提交首条消息，支持 `mar-agent`、`codex`、`claude-code`、`opencode`，以各 Agent 实际支持的能力为准。Agent 内调用时，省略 `--runner` 则沿用调用方的 Agent 类型。从终端调用时，须指定 `--runner` 或 `--parent`；省略 `--runner` 时继承父会话的 Agent 类型。省略 `--model-id` 时使用目标 Runner 的默认模型。MAR 横向会话可使用获授权、已启用的对话模型，子会话还要求模型支持 Subagent；默认模型也须满足对应条件。创建会话不会覆盖 Web Composer 已保存的默认模型、思考强度或权限。`--message-file -` 从 UTF-8 stdin 读取。保存返回的 Agent ID，标题不是唯一寻址身份。

Agent 内执行 `start` 默认创建自己的直接子会话；用 `--relation peer` 创建独立横向会话，不自动向发起方回报。终端未指定 `--relation` 时，有 `--parent` 创建子会话，否则创建独立根会话。终端显式使用 `--relation child` 须指定 `--parent`；`--relation peer` 不能与 `--parent` 同用。旧 Node 不支持时，横向启动会失败，不会改为创建子会话。

`list --scope tree` 返回当前会话所在协作树，`graph <session-id>` 返回包含根的创建后代树。graph 默认最多 100 个节点，`--limit` 支持 1..100；结果包含 `rootSessionId`、`nodes` 和 `truncated`，只查询 Node 已知会话，不扫描 Agent 的原生会话历史。父子归属创建后不可修改，不代表权限、当前调度者或任务依赖。删除父会话会删除其后代，不影响独立会话；旧会话不从消息或标题推断关系。

按任务需要创建会话，标题用 `fixer#<任务编号> <描述>`、`reviewer#<任务或变更编号> <描述>`。没有固定人数、角色注册、会话池；角色、范围和验收条件可放入首条普通消息，持久指令通过 `prompt` 设置。各 Agent 按上文入口加载指南；目标会话不需要加载该指南才能接受协作消息。

`send` 有正文时默认使用 `--steer`，与 `agent_send` 一致。STEER 可使受管等待提前返回，后台任务继续运行。若无法在当前执行内交付，Node 可能中断该执行以交付新输入。`--queue` 用于明确要求延后处理的输入：在当前工作及前面的队列项结束后才消费，有活动 Goal 时还需等到 Goal 退出；后来的显式停止仍有效。纯 Goal 更新或审批不涉及消息投递。冲突、重复或旧选项在读取输入或发送请求前本地拒绝。start/send 自动生成 `clientMessageId`，也可传入 `--client-message-id`。消息回执在 `message.status` 和 `message.result` 中报告接受及投递事实，接受不保证立即处理。消息被接受后，通常无需另外回复或索取收悉确认，也无需仅为确认收到而立即检查历史。投递结果未知时先查看历史再重试；排队消息可通过 `queueItemId`/`clientMessageId` 关联。

`send --approval <approval-id> --decision approve|reject` 可单独决定审批，也可与正文或 Goal 一起提交；Node 仍核验审批有效性和目标归属。单独决定审批无需启动模型请求。

子 Agent 运行时，建议并行推进有意义且不重叠的工作，不重复委派内容。没有其他本地工作可做，且需要结果解除阻塞或收尾时，再考虑等待。通常简洁交付最终结果即可，无需例行汇报或重复发送完成消息；用户要求的更新、阻塞、范围冲突或待决策信息适合提前沟通。

Agent 会话中的 `start` 首条消息和 `send` 消息会在历史和队列中标注 `来自 {name}`，使用发送时的名称快照；悬停显示来源为会话及其 ID。网页分享访客消息使用相同的 `来自 {name}` 标题，悬停显示来源为网页分享；普通用户与分享页面原作者保留原有标题。终端用户直接输入不伪造会话来源。内部来源标记不会出现在消息正文中。

不带 `--run` 的 `wait` 与 `agent_wait` 一致：省略目标时选择直接子会话，默认等待终态 30 秒；显式指定目标时，即使只有一个，结果也通过 `agents` 数组返回。`--timeout 0ms` 读取快照，正数按传入时长等待。`stop <session-id>` 停止目标当前执行并清除 Goal，无需执行 ID；空闲时如实返回 idle，并清除 Goal。`wait --run` 通过既有 Watch 等待指定 Run 或审批，退出时释放观察；超时错误可附最后收到的有界 `progress`，没有观察时省略。无论哪种等待，超时或取消等待都不停止任务。Run 成功仍需核验产物与测试；子会话终态不会自动唤醒父会话的 sleep，需主动等待或读取。

`view` 返回状态、Goal 和有界最近活动，不公开 Run 或 Execution ID。

只有直接子会话的公开更新会被父会话自动收取。向其他会话 `send` 不建立订阅；显式 `wait` 只在本次调用期间监听，不会持续接收其后续更新。

会话共享文件和 Git 索引，不自动隔离 worktree 或创建 Git 工作流。提交、推送、PR、合并和外部消息仍需相应用户授权。变更结果未知时保留关联 ID，先查状态/历史再决定是否重试，不盲目重发；重启后不保证恢复内存回执或 Run。

`--json` 只输出一个结果/错误对象，key 和 code 使用稳定英文。退出码：1 失败，2 参数错误，3 授权错误，4 能力不支持，5 超时，6 结果未知，130 取消等待或搜索。

## 列出节点与执行命令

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

`nodes` 仅列出当前授权用户有终端使用权的 Node，首行是节点 ID、名称、在线状态、平台的列标题；`ssh` 可使用节点 ID，或使用在可访问节点中唯一的精确节点名称（包括离线节点在内进行重名检查）。同名时会拒绝连接并提示使用 ID；ID 与其他节点名称相同时优先匹配 ID。不带命令时打开交互 Shell。带命令时，CLI 按 SSH 的常见形式把节点后的参数传给远端 Shell，显示输出并返回真实退出码，便于 Agent 或脚本判断成功与否；拼接后的命令最多为 64 KiB UTF-8 字节，目标平台或 Shell 可能有更低限制。节点后以 `-` 开头的参数也是远端命令内容，无需额外的 `--`。不支持 `-t`、登录账号、端口、私钥等系统 SSH 选项，也不自动提权。不要在命令中传入密钥。

CLI 使用已就绪的 Node 直连或 Server 中继；未附着时可以改用另一条路径，不重复创建或执行命令。两种传输方式都由 Server 授权，命令始终以 **Node 服务账号**运行。企业 ADMIN 可以操作自己的个人 Node 和全部组织 Node，但不能使用其他用户个人 Node 的终端。

如果 Server 拒绝创建终端，`marctl ssh` 和 `marssh` 会以退出码 1 结束，不自动重试。排查时请记录 stderr 中的错误码和可用的请求标识 `requestId`、`upstreamRequestId`；如果错误响应不是结构化格式或超过大小上限，CLI 只显示通用拒绝提示。

`scp` 支持当前机器与有权限的 Node 之间、两个有权限的 Node 之间复制单个普通文件。Node 端点使用 `<节点ID|节点名称>://<绝对路径>` 或 `节点:<绝对路径>`，名称须在可访问 Node 中唯一，重名时使用节点 ID；没有节点前缀的路径是本机路径。与标准 `scp` 一样，已有普通目标文件默认覆盖，无需特殊开关，并保留原目标权限；`-p` 保留源文件权限及访问/修改时间，`-q` 不显示进度（默认已不显示）。其他 SCP 参数（包括 `-r` 和 SSH 专属连接选项）明确拒绝而非静默忽略。已有真实目标目录会自动追加源文件名，不必写完整目标文件名；以分隔符结尾的目录目标必须已存在，不会自动创建目录或误建同名文件。源目录、符号链接源或目标，以及目录内最终路径为目录或符号链接的情况均拒绝；源文件名在接收平台不合法时也会拒绝。Node 使用内置程序复制文件，不通过远端 Shell 启动。文件正文复用授权的 Terminal 二进制链路，**不是**系统 SCP 协议。CLI、Server 和 Node 须一起更新；不回退到旧 Shell 启动方式或文本协议。文件访问遵循各 Node 服务账号的权限；路径含空格时需要按本机 Shell 语法加引号。Windows Node 路径可在 `://` 后使用 `C:\absolute\path`。

目标文件在完整校验后原子发布，发布前失败不会替换原文件；强制终止进程时可能留下临时文件。复制已确认且两端复制进程正常退出后，远端终端已结束不算失败。发布后如果丢失最终确认或遇到其他清理错误，命令仍可能非零退出；重试前先检查目标文件。

单次 SSH 命令的 stdin、stdout 按原始字节传输，stderr 单独输出；交互式 SSH 仍使用 PTY。

## 转发 TCP 端口

在已配置 `marctl` 凭据的终端或 Agent 执行环境中运行。用法为 `-N -L [监听地址:]端口:主机:目标端口` 或 `-N -R [监听地址:]端口:主机:目标端口`，选项放在节点名之前。一条命令只转发一个端口，不执行远端 Shell：

```bash
marctl ssh -N -L 18080:127.0.0.1:8080 <node-id>
marctl ssh -N -R 19080:127.0.0.1:8080 <node-id>
```

- `-L`：在运行 CLI 的机器监听，由 Node 连接指定目标。示例中目标是 Node 自己的 `127.0.0.1:8080`。
- `-R`：在 Node 监听，由运行 CLI 的机器连接指定目标。示例中目标是运行 CLI 的机器自己的 `127.0.0.1:8080`。

目标可以是主机名或 IP，由连接目标的一侧解析。监听默认绑定 `127.0.0.1`；可指定本机地址，`*` 或空的监听地址字段表示所有 IPv4 网卡，IPv6 通配写 `[::]`。监听和目标的 IPv6 字面地址均用方括号，例如 `-R '[::]:19080:[::1]:8080'`。两种方向都复用现有 `marctl ssh` 凭据和 Node 使用权，通过 MAR Server 中继，无需额外配置 Node。任何能连到监听端口的主机或进程都可以访问目标服务，转发层不额外鉴权。

前台按 Ctrl+C 停止。用 `-fN` 可在后台运行，例如 `marctl ssh -fN -L 18080:localhost:8080 <节点ID>`。命令在监听就绪后打印 PID 并退出；可用 `kill <PID>` 等系统工具停止。端口占用时启动失败；撤权或断线会关闭转发，不会自动重连。

## 操作远程桌面

`marctl computer <节点> <输出目录>` 用 Cua Driver 操作远程桌面，使用与 `marctl ssh` 相同的凭据和 Node 使用权。无需管理权，也不限于 Agent 发起；只有工作区使用权不够。打开目标节点详情中的 Computer Use 开关即可启用该功能，不另设远程开关。收到 `COMPUTER_USE_DISABLED` 表示该节点的开关未开启。自动化期间不要同时操作同一桌面。

远程桌面操作只归创建账号，不绑定创建时的登录凭据。

```bash
mkdir -p captures
printf '%s\n' '{"code":"return await mar.screenshot();"}' | marctl computer linux ./captures
```

每行提供 `code` 和可选的 `timeoutMs`。CLI 会等待该脚本的最终回执；`yieldMs` 仅用于 MCP，CLI 请求中包含它会在执行前被拒绝。

每行 JSON 的 `code` 是一段 JavaScript。目标 Node 以 QuickJS async 函数体执行，可使用 `await` 和 `return` 返回 JSON。`mar.screenshot()` 截主屏，`cua.getApp({pid, windowId})` 返回窗口对象，再用 `app.getState({include_screenshot:true})` 截窗；`cua.call(name, args)` 调用受支持的 Cua 桌面函数，`cua.sleep(ms)` 等待。脚本没有 Node.js 模块、文件和网络 API。保持 stdin 打开即可逐行读取回执、发送后续脚本；PNG 保存到本地输出目录，路径列在 `images`。只在单次任务准备及执行期间占用桌面；保持 stdin 打开等待下一条请求不会占用。`DESKTOP_BUSY` 表示另一个 Computer Use 任务尚未收尾。若操作结果未知，CLI 先输出已收到的报告，再以 `OUTCOME_UNKNOWN`（退出码 6）结束。请重连后重新观察，不自动重放。
用 `await mar.display(capture)` 选择要下载的图片，最多四张。未选择时返回最近四张；脚本成功但没有截图时，自动返回一张主屏截图。`await mar.save(capture)` 返回的是 **目标 Node** 的临时路径，CLI 连接关闭后清理。要保留本机文件，请使用回执中的 `images` 路径。

`COMPUTER_CLEANUP_FAILED` 表示脚本已执行，但桌面清理失败。不要重跑该脚本。

在 Windows 上，用 `cua.call('click', {scope: 'desktop', x, y})` 按主屏截图坐标点击时，不会先切换前台窗口。可用 `button: 'right'` 打开右键菜单，再按新截图上的坐标选择菜单项。回执只确认输入已发送，应用是否响应需要另行观察。

## 长任务与断线

对同一 Server 和 Node、使用同一 CLI 凭据时，SSH、SCP 和 Computer Use 共用一条由本机后台进程持有的连接。每次调用单独开子流：有现成直连就使用直连，否则可使用中继。前台退出不会保留 Shell 或桌面租约；连接空闲 10 分钟后自动关闭。

排查连接问题时，在节点或首个文件端点前加 `--no-reuse`，例如 `marssh --no-reuse <节点> uname -a`、`marscp --no-reuse ./artifact.bin <节点>:///tmp/artifact.bin` 或 `marctl computer --no-reuse <节点> ./screenshots`。它只让本次调用绕过连接池，不会断开已有连接，也不会禁用直连。

Server 中继不设置固定传输速率上限。发送端逐帧异步写入，并让出事件循环处理其他操作；复制拥塞时暂停相应 pipe 或 CLI 输入，恢复后按顺序继续，不影响直连写者。普通终端持续读取以保留退出前的完整尾部；发送缓冲超限时明确终止对应中继，不静默丢帧或关闭其他终端的共享连接。退出状态不会越过输出，等待写入或确认时仍可中断；成功退出后的正常断线不会被误报为复制失败。无需新增命令参数；慢网络仍可能增加响应时间，这不是主机级带宽隔离。

连接建立有超时，但附着后的命令没有总运行时长或输出静默超时；保持连接即可等待长任务正常完成。CLI 退出或连接无法恢复时会关闭其创建的终端，不提供断线后的后台任务托管；Node 上已解除附着的终端最多保留 60 分钟。对于必须在断线后持续运行的作业，请另行使用受控的任务管理方式，不要依赖这个终端连接。
