---
title: 使用 marctl 管理节点
lastUpdated: 2027-01-01
---

# 使用 marctl 管理节点

`marctl` 是社区版和企业版都可用的节点命令行工具，可列出有权访问的节点、打开终端、运行单条命令、复制文件、转发端口或操作远程桌面。它通过 Server 授权连接节点，因此无需开放 SSH 端口。`ssh` 是命令名称，**不是系统 SSH 协议**。

在节点上由 MAR 工作台打开的普通终端、工作区 Agent 运行及其本地 MCP 子进程中，`marctl` 命令会自动加入 `PATH`。脚本可用 `MAR_NODE_CONTEXT=1` 判断是否由 MAR 启动，用 `MAR_USERNAME` 读取当前 MAR 账号用户名（不是昵称或系统账号）；自动化任务使用任务所有者的用户名。没有可信执行身份时，该变量为空，不会继承节点服务账号。环境变量只提供上下文信息，不授予节点权限，也不会改变对话的沙箱边界。

## 跨工作区协作

在工作区内可直接运行 `marctl agents list`。普通对话先开启「Agent 协作」，个人助理默认可用。对话没有当前工作区；访问其他工作区时也要同时指定节点和工作区。先运行以下只读命令，确认目标名称、ID 和连接状态。把 `N`、`W` 和 `S` 替换为节点、工作区和会话 ID。

```sh
marctl workspaces
marctl agents list --node N --workspace W
marctl agents show S --node N --workspace W
marctl agents schedule list --node N --workspace W
```

`list` 默认显示目标工作区的活跃会话。加 `--all` 可查看空闲会话，用 `--cursor` 翻页。不知道所属工作区时用 `marctl agents list --all --query 标题` 查找。查看整体进展用 `marctl overview`，查看待处理运行或未读通知分别用 `marctl runs list --attention` 和 `marctl notifications list --unread`。主动查询不会订阅全局事件。

`schedule` 管理指定工作区的计划任务，不是当前对话的自动化。创建任务要指定目标会话或新建会话。计划执行仍受原有权限限制。跨工作区启动会话须指定 `--runner`，不继承本地父会话。工作区 Agent 操作本工作区时省略地址。

**默认发送可能打断当前工作。** 若需独立结果，使用以下命令排队并让原会话收到一次结算通知。把 `ID` 换成这次输入的唯一标识，保留它以便回查。普通终端无法接收回执。

```sh
marctl agents send S --node N --workspace W --queue --wake --client-message-id ID -m "检查构建结果"
marctl agents history S --node N --workspace W --input ID
```

**跨工作区派发后没有确认？** 请从原账号和原调用位置按返回的 `recovery` 参数查询。若 `start` 未返回会话 ID，用 `marctl agents history --node N --workspace W --runner NAME --input ID`，将 `NAME` 和 `ID` 换成原来的 `--runner` 值与 `clientMessageId`。使用 `--wake` 时也可这样查询。`send` 则按上例指定原会话。`accepted: true` 只证明已接纳，进度看 `status`。`edited: true` 表示输入已修改。`UNKNOWN` 表示仍无法确认，例如节点已重启。请核实原任务或询问接收方，不要重发、换 ID 或改投。

接纳不代表完成。要关注正在执行的任务，先运行 `marctl agents view S --node N --workspace W`。若顶层的 `activeTurnId` 为 `null`，当前没有可关注的轮次。否则用这个值替换 `T`，运行 `marctl subscribe --node N --workspace W --session S --turn T`。只有 `bound: true` 才表示已关注。若订阅时该轮次已经结束，可直接查看返回的结果或用 `marctl agents history S --node N --workspace W --turn T` 核实原轮次，不要改用新轮次的 ID。

用 `marctl subscriptions` 查看，`marctl unsubscribe --subscription ID` 只取消关注，此处 ID 是订阅 ID。同步 `wait` 不订阅。结果不明时用原输入 ID 或 `history --turn T` 核实，不要重发。审批前先用 `approval show` 确认请求和影响，再根据用户明确授权决定。用 `view --questions` 查看待答问题，`question answer --help` 查看答复格式。

能访问工作区不代表能操作节点。`marctl nodes --json` 中的 `canUseNode` 表示节点使用权。远程桌面还要求目标开启 Computer Use；在对话中执行 `marctl computer N .` 时下载的截图在对话沙箱内。对话不支持本地端口转发，复制文件时使用单个文件和远端绝对路径。

## Agent 按需加载指南

在 MAR 管理的工作区中，MAR Agent 可使用内建 `marctl` 技能；Codex、Claude Code 和 OpenCode 可通过内建 `mar_cli` MCP 的 `load_guide` 工具读取同一份指南。客户端是否显示服务说明取决于对应 Agent。

加载指南只返回说明，不会执行命令，也不会增加权限。Agent 仍通过自己的 Shell 工具运行 `marctl`；需要时用本地 `help` 查看参数。仍在当前上下文中的指南无需重复加载。

## 查看命令帮助

```text
marctl help
marctl help ssh
marctl ssh --help
marnodes --help
marssh --help
marscp --help
```

这些命令也支持 `-h`，查看帮助不需要配置或连接 Server。`marctl help` 显示所有子命令；例如 `marctl help ssh` 或 `marctl ssh --help` 查看某项操作。`marnodes`、`marssh`、`marscp` 是对应操作的独立命令入口，帮助只显示该命令的用法。注意：`marssh <节点> tool --help` 的 `--help` 会传给远程命令；`marscp --` 后不再解析选项，远端文件名通配符仍会生效。

## 查看 CLI 版本

```text
marctl version
marctl --version
marnodes --version
marssh --version
marscp --version
```

这些命令也支持 `-V`。输出的是本机安装的节点包版本，不是 Server 版本；查询无需配置、授权或连接 Server。`marctl help version` 或 `marctl version --help` 查看说明。`marssh <节点> --version` 中的选项会传给远端命令，不会查询本机 CLI 版本。

## 执行上下文授权

`marctl` 只能在 MAR 管理的执行环境中使用。在节点上的工作台终端或用户发起的工作区 Agent 运行中，它使用当前用户的节点权限；自动化任务使用任务所有者的权限。无需另配密钥、环境文件或授权变量。

Server 会在每次请求时检查凭据、账号、登录会话（如适用）和当前权限。凭据自签发起 **24 小时后过期**，不会自动续期；过期后重新打开工作台终端，或提交新的获授权输入。目标续作和工具调用不会延长凭据有效期。普通系统终端和外部脚本不能自行访问节点；不支持管理员密钥、主目录配置文件或 `--env-file`。不要复制、保存或转发执行环境中的用户凭据。

凭据由 Server 签名。普通 Server 重启不会使尚未过期的凭据失效，也不会延长有效期；重连后仍会重新检查当前权限。升级时应同时更新 Server 和节点（CLI 随节点安装）。若升级改变了凭据格式，旧终端中的凭据不能转换使用；首次升级后请重新打开工作台终端，或提交新的获授权输入。

<a id="协同工作区会话"></a>

## 在工作区中协同处理会话

在工作区终端或 Agent 运行中，可省略 `show/view/config/history/graph/rename/prompt` 的会话 ID，命令会使用当前会话；指定 ID 时以指定会话为准。没有当前会话时命令会报错，不会猜测最近会话。未指定目标或 `--all` 时，`list` 查询当前工作区。

`send`、`goal`、`stop` 和 `approval decide` 必须指定目标会话。不带 `--run` 时，`wait` 可省略目标，等待当前会话的直接子会话；只想等某个会话时，写明它的 ID。等待特定运行用 `wait <session-id> --run <run-id> --timeout 30s`。

使用 `marctl agents rename [<session-id>] --title 'fixer#42 Updated title' --json` 修改标题，首尾空白会去除，标题须非空且最多 160 字符。不限制 parent 关系，沿用 Web 改名链路，不启动或打断执行。查询当前标题使用 `agents current --json`。

`view [<session-id>] --json` 返回会话状态、当前目标和有限的近期活动，不包含完整历史。需要历史时用 `history [<session-id>] --cursor <cursor> --limit <1..100> --json` 分页读取；首次读取可省略 `cursor`。程序处理 `history --json` 时，可在 `segments[].items[]` 中筛选 `kind === "assistant_message"`，正文位于 `payload.text`。

已有会话可用 `marctl agents config <session-id> --model-id <id> --effort high --json` 切换模型和思考强度，两个选项也可单独使用；未指定字段和权限保持不变，`--effort ""` 使用 Agent 的原生默认值。配置只影响既有链路中的后续执行，不重启当前执行；`agents start` 也支持 `--effort`。

`--model-id` 使用目标 Agent 配置中的 `models[].id`。MAR Agent 对应内部模型配置 ID，不是显示名或上游模型 ID。请求和会话摘要使用 `modelId`；旧 `--model` 选项及请求字段 `model` 均拒绝。

通过 `start`、`send` 或 `goal set` 派发的协作任务默认不发送自动通知，避免重复提醒；仍可查看状态和历史。之后由用户手动输入时恢复普通通知规则。获授权的显式通知不受影响。

`agents` 默认使用当前节点和工作区。指定其他工作区时同时提供 `--node` 与 `--workspace`。会话 ID、游标和地址都不是授权。没有当前会话时，请显式指定会话 ID。

会话列表、ID 查询和 `list --query <名称片段>` 只查目标节点已登记或缓存的会话，不会扫描 Agent 的原生历史。MAR 创建的会话会登记；外部会话需先在工作台中发现。查询不会启动或恢复任务。结果数量有限；超出范围时以 `truncated` 标记，普通列表不支持翻页。ID 无效时，`SESSION_NOT_FOUND` 的 `details` 可能提供同一工作区内最多 3 个相近候选，但不会代替你选择或重试。`wait` 失败时，JSON 错误会包含目标会话、运行阶段及可用诊断信息。

`list` 支持 `--scope tree|active`、`--query <标题片段>` 和 `--limit <1..100>`。有当前会话时默认列出其协作树（包括空闲会话）；独立终端默认只列运行或休眠中的会话，指定 `tree` 则需要当前会话。标题查询不区分大小写，并会规范化全角字母等兼容字符。默认最多 10 项，最多 100 项；活跃会话排在前面，其余按最近活动排序。结果中的 `truncated` 表示还有匹配项未显示；普通列表不支持翻页。`show` 返回精简会话详情，包括状态、模型、推理强度、排队数量、最新消息、最多 3 个近期工具和待审批摘要；完整历史、目标、计划任务和协作关系分别用 `history`、`goal`、`schedule`、`graph` 查询。未知的模型或推理强度显示为 `null`。

会话状态为 `RUNNING`、`IDLE` 或 `SLEEPING`。`SLEEPING` 表示当前任务确实正在前台等待；工具自身的 `state` 仍使用 `IN_PROGRESS`、`COMPLETED` 等值。近期活动和消息只提供摘要：活动摘要最多 100 个 Unicode 字符，工具名最多 128 个，最新消息最多 300 个；`truncated` 表示内容被截短。需要完整记录时查询 `history`。

## 搜索会话历史

每次选择一条命令。请将 `<session-id>` 换成有权访问的会话 ID，将 `<ref>` 换成搜索结果中的消息引用，保留引号。

```bash
marctl agents search 'Node Connection' --json
marctl agents search 'Node Connection' --session '<session-id>' --json
marctl agents search 'Node Connection' --all --json
marctl agents search --all --json -- --help
marctl agents history '<session-id>' --message-ref '<ref>' --json
marctl agents history '<session-id>' --message-ref '<ref>' --query='Node Connection' --json
```

默认搜索当前会话。用 `--session` 指定会话，或用 `--all` 搜索当前授权工作区内已知会话（包括子会话）；没有当前会话时必须指定范围。权限与 `agents history` 相同。默认最多返回 20 条，可用 `--limit` 设置 1–100 条。`partial` 表示未能完整搜索，`truncated` 表示部分结果未显示或因输出上限提前停止。

使用命中的 `sessionId` 和 `messageRef` 打开原文；如果命中返回的是 `segmentId` 和 `itemId`，改用 `--segment-id <id> --item-id <id>`。定位读取只返回命中及附近的公开消息，不改变普通 history 的分页行为。

定位读取每条消息最多返回 4,000 个 UTF-16 单元。要查看长消息中搜索词附近的内容，请用 `--query` 传入原搜索词。`queryMatched: false` 表示当前消息正文未找到该词，因此返回正文开头；`truncated` 表示仍有正文未显示。

在工作区回复里引用证据，可运行 `marctl agents search 'Node Connection' --all --cite 1 --json`，将返回的 `reference` 对象放入 [`mar-session` 引用卡](../workbench/conversation.md#会话引用卡)。`--cite 1` 选择本次搜索的第一条命中，用于历史分页时选择本页第一条公开消息。结果顺序可能变化，请核对所选消息。若 `reference` 为 `null`，请查看本次返回的命中数 `available`；`partial: true` 表示搜索不完整，不能据此判断消息不存在。要精确引用某条消息，请用上文任一锚点加 `--cite anchor`。同时加 `--query` 可核对原消息；若 `queryMatched: false`，请先重读原消息再引用。仅引用会话用 `marctl agents history S --cite session`。跨工作区时加 `--node N --workspace W`。默认不附摘录；只有确定片段适合随回复保存和分享时，才在搜索中加 `--excerpt`。

## 自动化

`marctl agents schedule` 在当前或明确指定的已授权工作区管理计划任务。`list` 默认列出整个工作区的任务，并返回 `tasks[]` 和 `nextCursor`。用 `--current` 只列当前会话任务，或用 `--session <session-id>` 指定会话；两者不能同时使用，且没有当前会话时不能用 `--current`。用 `--cursor` 继续读取时保留原筛选条件。`get`、`update`、`runs` 必须使用任务 ID（`--task <task-id>`），不能传会话 ID。`runs` 用 `--page` 分页；返回触发时间、结果和可用的运行引用，不返回任务正文。

`create` 总是新建任务，不会覆盖现有任务。默认关联当前会话；用 `--session <session-id>` 指定同一工作区内的会话。若每次触发都要新建会话，使用 `--new-session --runner <runner>`，并在 `--model-id <id>` 或 `--default-model` 中选择一个；`--effort <value>` 可选。没有当前会话时，必须指定目标。

让 Agent 新建「18 点检查构建」这类任务时，除非说明重复周期，否则只运行一次。系统知道节点时区且日期无歧义时，会安排在下一次 18:00；日期或时区不明确时，Agent 会先询问缺少的信息。创建回执会显示下次触发时间和时区。修改已有任务的一个时刻时，其他未提及的时刻和周期保持不变。

将创建回执或列表中的 `taskId` 用作 `TASK_ID`，并将详情中的当前 `revision` 用作 `REVISION`：

```sh
marctl agents automation list --current --limit 20 --json
marctl agents automation create --name 'Build review' --triggers-file triggers.json -m 'Check build results' --json
marctl agents automation get --task "$TASK_ID" --json
marctl agents automation update --task "$TASK_ID" --expected-revision "$REVISION" --message-file task.txt --json
marctl agents automation runs --task "$TASK_ID" --page 1 --json
```

`--triggers-file` 必须是 UTF-8 JSON 数组，不接受 Cron 表达式。每小时规则 `hourly` 填非空 `minutes` 数组（0–59 的整数），不填 `time`；其他规则各填一个 `HH:mm`。新任务使用节点时区，修改任务沿用已保存时区。`once` 必须明确指定未来日期，CLI 不会替你猜日期。以下示例每小时在第 15、45 分钟触发：

```json
[
  { "kind": "once", "date": "2030-03-21", "time": "14:30" },
  { "kind": "hourly", "minutes": [15, 45] },
  { "kind": "daily", "time": "10:00" },
  { "kind": "weekly", "time": "09:00", "weekdays": [1, 2, 3, 4, 5] },
  { "kind": "monthly", "time": "09:00", "monthDays": [1, 15] }
]
```

`weekly.weekdays` 使用 0（周日）至 6（周六），`monthly.monthDays` 使用 1–31；该月不存在的日期不会触发。更新时提供 `--triggers-file` 会替换全部触发时间，省略则保留原计划。用 `-m` 或 `--message-file` 提供不超过 20,000 字符的任务正文。两个文件参数都支持用 `-` 从 stdin 读取，但每条命令只能有一个参数读取 stdin。

更新时至少提供名称、触发时间或任务正文之一。修改自己的任务会直接生效；修改他人任务会返回 `proposalId` 和 `baseRevision`，由有工作区权限的成员在 Web 中处理。提议被接受后，接受者成为任务所有者，后续任务以其身份运行。遇到版本冲突时先重新读取；写入结果不明时先检查任务，不要直接重试。CLI 不支持暂停、恢复、删除任务或审批提议，请前往[自动化页面](../workbench/sessions.md#自动化)。

## 持久指令与审批

在普通工作区会话中，使用 `prompt get/set/clear` 读取、设置或清除持久指令；省略会话 ID 时使用当前会话。`set` 可用 `-m` 或 `--message-file`（支持 stdin）提供内容；空白内容不会清除指令。更改不会改标题、权限或中断正在运行的任务，从之后的执行开始生效；排队消息开始处理时会读取最新指令，也不会删除 Agent 原有历史中的旧指令。

`show` 的 `pendingApprovals` 列出当前运行中待处理的审批摘要：`runId`、`approvalId`、`name`、`summary` 和 `truncated`。`pendingApprovalsTruncated` 表示列表不完整；完整记录可查 `history`。摘要不包含工具原始参数。在等待特定运行的命令中加上 `--until approval` 并指定正数超时时长时，命令会在出现审批请求时提前返回 `stopReason: APPROVAL_REQUIRED` 和摘要，但不会停止任务；如果任务已结束，则返回终态。旧版节点不支持此选项时会明确报错。

**先核对目标会话、待审批操作和你的权限。** 收到协作消息不等于获得审批权限。两种命令都要提供会话 ID、审批 ID 和决定（`approve` 或 `reject`），但对运行 ID 的要求不同：

- `send <session-id> --approval <approval-id> --decision approve`：节点根据待审批项查找运行，不接受 `--run`。
- `approval decide <session-id> --run <run-id> --approval <approval-id> --decision approve`：必须用 `--run` 指定根运行 ID。

要拒绝，请将示例中的 `approve` 换成 `reject`。成功回执只表示决定已受理，不代表任务完成，请继续查看状态或等待结果。过期、重复或目标不匹配的请求会被拒绝。网络中断后若结果不明，先查状态或历史再决定是否重试；待审批项消失不代表已批准。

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

`start`、`send` 和 `goal set` 可用 `-m` / `--message` 直接传文本，或用 `--message-file` 读取 UTF-8 文件或 stdin；两种选项不可同时使用。消息中的文件路径必须是目标会话获授权可访问的路径；不会自动从运行 CLI 的电脑上传文件。`goal set` 不接受保留字 `--clear`；要清除目标，请用 `goal clear`。

`start` 默认在当前工作区创建会话并发送首条消息。可选 Agent 类型为 `mar-agent`、`codex`、`claude-code` 和 `opencode`，具体取决于各 Agent 支持的能力。在 Agent 会话中省略 `--runner` 时沿用当前 Agent 类型；从终端启动时须指定 `--runner` 或 `--parent`，未指定 Agent 类型则继承父会话。省略 `--model-id` 时使用目标 Agent 的默认模型。独立协作会话须使用已授权且启用的对话模型；子会话还要求模型支持 Subagent。创建会话不会更改 Web 输入区保存的默认模型、推理强度或权限。`--message-file -` 从 UTF-8 stdin 读取。请保存命令返回的 Agent ID；标题不能唯一标识会话。

在 Agent 会话中运行 `start` 默认创建直接子会话；使用 `--relation peer` 可创建独立会话，它不会自动向发起方报告结果。从终端运行时，提供 `--parent` 即创建子会话，否则创建独立会话。终端使用 `--relation child` 时必须提供 `--parent`；`--relation peer` 不能与 `--parent` 同用。不支持独立会话的旧版节点会明确拒绝请求，不会改为创建子会话。

`list --scope tree` 列出当前会话所在的协作树；`graph <session-id>` 列出指定会话及其后代，默认最多 100 项，`--limit` 可设为 1–100。结果包含 `rootSessionId`、`nodes` 和 `truncated`，仅限节点已知会话，不扫描 Agent 原生历史。创建后无法更改父子关系；此关系不代表权限、任务负责人或任务依赖。删除父会话也会删除其后代，但不会删除独立会话。旧会话不会根据消息或标题推断关系。

按任务需要创建会话。可用 `fixer#<任务编号> <描述>` 或 `reviewer#<任务或变更编号> <描述>` 作为标题，并在首条消息中说明职责、范围和验收要求；需要跨任务保留的指令用 `prompt` 设置。目标会话无需加载本指南即可接收协作消息。

`send` 提供正文时默认使用 `--steer`：新输入可让等待提前返回，但不会停止后台任务；为投递消息，节点也可能中断当前 Agent 执行。要延后处理，使用 `--queue`；排队消息会等当前工作和前面的队列项完成，若目标有活动任务，则还要等该任务结束。显式停止仍会生效。目标更新和审批决定不属于消息投递。命令会在读取输入或发送请求前拒绝冲突、重复或已废弃的选项。`start`、`send` 默认生成 `clientMessageId`，也可通过 `--client-message-id` 指定。回执中的 `message.status` 和 `message.result` 说明消息是否已接受及投递；接受不代表已立即处理。若投递结果不明，先查历史再重试；可用 `queueItemId` 或 `clientMessageId` 对照排队消息。

`send <session-id> --approval <approval-id> --decision approve|reject` 可单独决定审批，也可与消息或目标更新一起提交。节点仍会检查审批是否有效及目标会话是否匹配。单独提交审批决定不会启动模型请求。

使用子 Agent 时，可并行推进不冲突的工作，避免重复委派。只有在需要其结果才能继续或结束任务时才等待；阻塞、范围冲突和需用户决定的事项应及时说明。

Agent 会话中的 `start` 首条消息和 `send` 消息会在历史和队列中标注 `来自 {name}`，使用发送时的名称快照；悬停显示来源为会话及其 ID。网页分享访客消息使用相同的 `来自 {name}` 标题，悬停显示来源为网页分享；普通用户与分享页面原作者保留原有标题。终端用户直接输入不伪造会话来源。内部来源标记不会出现在消息正文中。

不带 `--run` 的 `wait` 默认等待 30 秒；未指定会话时等待直接子会话。显式指定会话后，结果放在 `agents` 数组中。`--timeout 0ms` 立即读取状态；正数表示等待时长。`stop <session-id>` 停止当前任务并清除目标；即使会话空闲也会清除目标。`wait --run` 等待指定运行或审批。超时或取消等待不会停止任务；超时错误可能包含最近收到的 `progress` 摘要。任务报告成功后仍应检查产物和测试。子会话完成不会自动唤醒父会话；需要主动查询或等待。

`view` 只显示状态、目标和最近活动摘要。需要完整对话时，请用 `marctl agents history`。

父会话会自动收到直接子会话的公开更新。向其他会话发送 `send` 不会订阅其更新；`wait` 仅在命令执行期间等待，不会持续监听之后的消息。

同一工作区的会话共享文件和 Git 索引，不会自动创建隔离 worktree。提交、推送、PR、合并和外部消息仍须获得相应授权。写入结果不明时记录关联 ID，并先查状态或历史再决定是否重试；节点重启后，内存中的回执和运行状态不保证恢复。

`--json` 只输出一个结果/错误对象，key 和 code 使用稳定英文。退出码：1 失败，2 参数错误，3 授权错误，4 能力不支持，5 超时，6 结果未知，130 取消等待或搜索。

## 列出节点与执行命令

在工作区里，可以直接对 Agent 说：“去 MAR 的 dev 节点看看 build.txt 里的构建号，把 reports 目录带回当前工作区。”把 `dev` 换成实际节点名或 ID。自己操作时，先用 `marnodes` 核对平台和在线状态。

下面列出命令格式。请替换为实际的节点 ID、名称或路径，不要输入尖括号或 `|`。**复制会覆盖已存在的目标文件。** 使用 `scp` 或 `marscp` 前，先核对目标路径并备份需要保留的文件。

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

`nodes` 只列出当前账号获准打开终端的节点，并显示 ID、名称、在线状态和平台。`ssh` 接受节点 ID，或可访问节点中唯一的完整名称；名称重名（包括离线节点）时会提示改用 ID，ID 优先于同名节点名称。不带命令时打开交互终端；带命令时将其传给远端 Shell，并返回实际退出码，便于判断成功或失败。命令总长最多 64 KiB UTF-8，目标系统可能限制更短。节点名后的 `-` 开头参数也作为远端命令传递，无需额外的 `--`。不支持系统 SSH 的 `-t`、账号、端口或私钥选项，也不提供提权。不要把密钥放进命令。

交互终端和单次命令都会加载个人环境变量，以及适用于目标节点的组织和节点变量。Git 按仓库远程地址匹配你的个人凭据。切换目录不会加载工作区变量或改变 Git 策略。修改设置后请重新连接，不要输出凭据或完整环境变量。

CLI 会使用已就绪的节点直连，或通过 Server 中继；连接尚未建立时可以切换路径，不会重复执行命令。两种方式都受 Server 授权，远程命令始终以**节点服务账号**运行。企业版 ADMIN 可使用自己的个人节点和组织节点，不能打开其他用户的个人节点终端。

如果 Server 拒绝创建终端，`marctl ssh` 和 `marssh` 会以退出码 255 结束，不自动重试。排查时请记录 stderr 中的错误码和可用的请求标识 `requestId`、`upstreamRequestId`；如果错误响应不是结构化格式或超过大小上限，CLI 只显示通用拒绝提示。

写脚本时把选项放在节点名前，例如 `marssh -Tn -o BatchMode=yes -o ConnectTimeout=10 dev 'cat build.txt'`。命令默认不分配交互终端（`-T`），也无需交互登录。`-n` 关闭标准输入，通过管道传脚本时不要加。超时按每次建连请求和附着计算，不限制命令运行时长。远端命令本身也可能返回 255，请先检查 stderr 再决定是否重试。

### 复制文件与目录

**先核对目标。** 同名文件会逐个覆盖，失败时目录可能只复制了一部分，重试前请检查目标。以下示例中，把 `dev` 换成有权访问的 Linux 节点，`./` 表示本机当前目录。

```bash
marscp -r dev:reports ./
marscp first.txt second.txt dev:inbox/
marscp 'dev:/tmp/*.log' ./
```

第一条命令创建或更新 `./reports`，包括子目录中的文件。第二条把两个文件传到节点服务账号主目录下已有的 `inbox`。第三条下载匹配的日志。远端通配符要用引号保护，避免本机 Shell 提前展开；只在路径末段使用 `*`、`?` 或方括号模式。多源和通配符复制都要求目标目录已存在。

`dev:`、`dev:~/`、`dev:./` 都表示节点服务账号主目录，绝对路径可写为 `dev:/tmp/file`。单字母节点名请用 ID 或 `a:///tmp/file`，因为 `a:/tmp/file` 表示本机盘符路径。也可以在两个获授权节点之间复制。

已有目标目录会追加源名称。加 `-r` 时可在已有父目录下创建新目标目录。遇到符号链接条目或接收端不合法的文件名会拒绝复制。目录或通配符选中的文件名若不是有效的 UTF-8，请在源端改名后再重试。覆盖文件默认保留目标权限，`-p` 改为保留源权限和访问、修改时间；`-q` 关闭进度显示（默认已关闭）。不支持系统 SCP 连接选项。

复制由节点内置程序完成，不启动远程 Shell；文件数据通过获授权的终端二进制连接传输，**不是**系统 SCP 协议。请同时升级 CLI、Server 和节点，不支持回退到旧传输方式。节点服务账号必须有文件访问权限。本机路径中的空格需按当前 Shell 语法加引号；Windows 节点路径可写为 `C:\\absolute\\path`。目标文件校验后才会原子替换；发布前失败不会覆盖旧文件，但强制终止可能留下临时文件。复制已确认且双方复制进程正常退出后，即使远端终端已结束也不算失败；若复制已发布但命令因最终确认或清理错误返回非零，重试前先检查目标，避免重复覆盖。

单次 SSH 命令的 stdin、stdout 按原始字节传输，stderr 单独输出；交互式 SSH 仍使用 PTY。

## 转发 TCP 端口

**能连接监听端口的主机或进程都可访问目标服务，转发不会另行验证客户端身份。** 无需共享时保留默认的回环监听地址。将 `<node-id>` 替换为获授权的节点 ID，只执行所需方向的命令。

在已授权的工作台终端或 Agent 执行环境中运行。使用 `-N -L [监听地址:]端口:主机:目标端口` 或 `-N -R [监听地址:]端口:主机:目标端口`，并将选项放在节点名之前。每条命令只转发一个端口，不执行远端 Shell：

```bash
marctl ssh -N -L 18080:127.0.0.1:8080 '<node-id>'
marctl ssh -N -R 19080:127.0.0.1:8080 '<node-id>'
```

- `-L`：在运行 CLI 的电脑监听，由节点连接目标。示例目标是节点自身的 `127.0.0.1:8080`。
- `-R`：在节点上监听，由运行 CLI 的电脑连接目标。示例目标是这台电脑自身的 `127.0.0.1:8080`。

目标地址可以是主机名或 IP，由发起连接的一侧解析。默认只在 `127.0.0.1` 监听；也可指定本机地址。`*` 或空监听地址会开放到所有 IPv4 网卡，`[::]` 表示 IPv6 通配地址。IPv6 地址必须加方括号，例如 `-R '[::]:19080:[::1]:8080'`。两种转发都通过 Server 中继，使用现有 `marctl ssh` 凭据和节点权限，无需修改节点配置。

前台按 Ctrl+C 停止。用 `-fN` 可在后台运行，例如 `marctl ssh -fN -L 18080:localhost:8080 <节点ID>`。命令在监听就绪后打印 PID 并退出；可用 `kill <PID>` 等系统工具停止。端口占用时启动失败；撤权或断线会关闭转发，不会自动重连。

## 操作远程桌面

`marctl computer <节点> <输出目录>` 使用 Cua Driver 操作远程桌面。它沿用 `marctl ssh` 的凭据和节点权限；不需要 Agent 运行权限或节点管理权，但仅有工作区权限还不够。请在目标节点详情中启用 Computer Use。错误 `COMPUTER_USE_DISABLED` 表示开关未启用。同一桌面正在自动操作时，不要手动同时操作。

远程桌面操作归发起操作的账号，不绑定创建时使用的登录凭据。

```bash
mkdir -p captures
printf '%s\n' '{"code":"return await mar.screenshot();"}' | marctl computer linux ./captures
```

每行提供 `code` 和可选的 `timeoutMs`。CLI 会等待该脚本的最终回执；`yieldMs` 仅用于 MCP，CLI 请求中包含它会在执行前被拒绝。

每行 JSON 的 `code` 是 JavaScript，由目标节点以 QuickJS async 函数体执行；可用 `await`，并用 `return` 返回 JSON。`mar.screenshot()` 截取主屏；用 `cua.getApp({pid, windowId})` 获取窗口，再调用 `app.getState({include_screenshot:true})` 截取窗口。`cua.call(name, args)` 执行受支持的桌面操作，`cua.sleep(ms)` 等待。脚本不提供 Node.js 模块、文件或网络 API。保持 stdin 打开可继续发送脚本并读取结果。PNG 保存到本机输出目录，路径列在 `images`。桌面只在脚本准备和执行期间被占用，等待下一条输入时不会占用。`DESKTOP_BUSY` 表示其他任务仍在使用桌面。操作结果不明时，CLI 会先输出已收到的报告，再以 `OUTCOME_UNKNOWN`（退出码 6）退出；请重新连接并观察，不要自动重放操作。

用 `await mar.display(capture)` 选择最多四张要下载的图片；未选择时返回最近四张。脚本成功但没有截图时，会自动返回一张主屏截图。`await mar.save(capture)` 返回目标节点上的临时路径，连接关闭后即清理。要保留本机图片，请使用回执中的 `images` 路径。

`COMPUTER_CLEANUP_FAILED` 表示脚本已经执行，但桌面清理失败。不要重新运行脚本。

在 Windows 上，用 `cua.call('click', {scope: 'desktop', x, y})` 可按主屏截图坐标点击，而不会先切换前台窗口。可用 `button: 'right'` 打开右键菜单，再依据新截图选择菜单项。回执只表示点击已发送；请观察桌面确认应用是否响应。

## 长任务与断线

对同一 Server 和节点使用相同 CLI 凭据时，SSH、SCP 和 Computer Use 会复用本机后台进程持有的连接。每次调用单独建立数据流；有可用直连时优先使用，否则通过中继。CLI 退出后不会保留 Shell 或桌面占用；连接空闲 10 分钟后关闭。

排查连接问题时，可在节点名称或首个文件端点前加 `--no-reuse`，例如 `marssh --no-reuse <节点> uname -a`、`marscp --no-reuse ./artifact.bin <节点>:///tmp/artifact.bin` 或 `marctl computer --no-reuse <节点> ./screenshots`。它只让本次调用不复用连接，不会断开现有连接或关闭直连。

Server 中继没有固定速率上限，但网络较慢时响应也会变慢。中继缓冲区超限会明确终止受影响的传输，不会静默丢弃数据，也不会关闭其他终端连接。命令已成功结束后发生的普通断线不会被误报为复制失败。

连接建立有超时；连接成功后，命令没有总运行时长或无输出超时，可保持连接等待长任务完成。CLI 退出或连接无法恢复时，会关闭它创建的终端；断开后不托管后台任务。节点上的脱离终端最多保留 60 分钟。需要断线后继续运行的作业，请使用单独管理的任务方式，不要依赖此终端连接。
