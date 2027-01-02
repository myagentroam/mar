---
title: 配置和使用 MAR Agent
lastUpdated: 2027-01-02
---

# 配置和使用 MAR Agent

MAR Agent 内置于节点，无需安装外部 Agent CLI。每个用户都可在“管理 → MAR Agent 模型”添加和管理自己的个人模型；组织模型由有权管理员维护和授权。有可用对话模型的用户即可在新会话中选择 **MAR Agent**。

Server、Web 和节点的版本切换及旧节点升级限制见[升级 MyAgentRoam](../deployment/upgrade.md)。

## 选择和管理网络代理

在 API Key 模型、OAuth 凭据或支持 SOCKS5 的连接器中，选择 **使用网络代理** 可复用已保存的地址。只用于当前配置时，选择 **自定义 SOCKS5 地址** 并填写有效地址，不能留空；不需要代理且该字段可选时，选择 **不使用代理**。订阅模型沿用凭据的选择。

自定义地址默认隐藏。地址可能包含用户名和密码，请在停止共享屏幕后再点击右侧的眼睛图标查看，再次点击即可隐藏。OAuth 凭据详情中的地址也可这样查看，但不能直接修改。编辑或重新登录时会重新读取已保存的配置。仅切换代理模式会保留本次填写的内容，保存时只应用当前选择；关闭表单会丢弃未保存的内容。

1. 在 **管理 → 网络代理** 选择 **新增代理**，填写名称和 SOCKS5 地址。眼睛图标只能显示本次输入的地址。个人代理仅本人可直接选择。企业管理员可选择有权管理的组织，保存后通过 **授权** 共享给用户或组织。模型或连接器授权不会授予单独选择代理的权限。
2. 只向可信节点和脚本提供代理：它们可读取含密码的完整地址。保存后管理页面不回显资源地址，编辑时留空保留，输入新地址则替换。选择 **测试** 可检查服务器能否通过代理连接测试目标，成功不代表执行节点也能连通。
3. 回到要配置的表单，选好归属，再按名称选择可用代理并保存。更换地址后，后续获取配置或凭据时使用新地址，已开始的任务不会被中止。

组织配置可选择自己的个人代理，或该组织可用的组织代理。给成员[授权模型](#配置使用授权)或[授权连接器](#连接器配置与图片生成)即可，**不必另授代理**。API Key 模型和连接器使用各自配置的代理；订阅模型和使用 Codex OAuth 的图片生成沿用凭据的代理。

只有需要成员自行选择代理时，才给成员或其所在组织授予代理使用权。撤销这项授权前，请检查成员的个人配置。若共享配置仍报代理权限错误，请检查代理及其所有者是否已启用、所需的组织授权是否仍有效。

点击代理所在行，或将焦点移到代理名称后按 Enter，可查看代理信息和引用它的配置。删除前请核对影响范围。删除不可撤销，原配置仍会标出已删除的代理；同名新建不会修复引用。代理已禁用、已删除或无权访问时，请联系管理员恢复启用或授权，或编辑受影响的配置改选代理。请求不会自动绕过代理。

## 配置模型

OpenAI Responses 与 Anthropic Messages 的 API Key 模型可以单独配置 **SOCKS5 代理**，格式为 `socks5://[username:password@]host:port`，用户名或密码中的特殊字符需要 URL 编码。自定义地址在编辑时按需读取；不修改则保留，选择 **不使用代理** 并保存后移除代理，复制模型会继承代理且可修改。代理从执行节点连接，`localhost` 指该节点，不是浏览器或 Server；代理失败不会绕过代理重试。Responses 的 HTTP/1.1、HTTP/2、WebSocket 和 Anthropic 请求均使用此设置，执行节点必须声明支持模型 SOCKS5，否则需先升级节点。订阅模型始终沿用 OAuth 凭据的代理，不提供模型级覆盖。完整自定义代理地址只在授权编辑表单中读取，不进入模型列表、日志或会话记录；请勿公开截图中的代理密码。辅助任务使用其实际选中模型的代理，Web Fetch 等工具不继承模型代理。

模型表单的 **上下文回收** 可选「关闭」或「自动」，默认关闭。关闭时不做常规回收，自动 Compact 和媒体硬限额回收仍生效。自动模式下，模型自主成功记录 `thought` 后的下一次请求，以及上一轮正常完成后的下一轮首个请求，可以触发常规回收检查。升级后，原「带思考摘要的 GC」归并为「自动」，原「自动」和「关闭」设置保留。两种模式均要求运行节点支持按模型控制上下文回收。更改对后续执行生效。

**裁剪后无法恢复旧记录。** 普通工作区会话不会自动裁剪。等任务和队列结束后，输入 `/prune`（无参数）并确认。历史日志超过 20 MiB 时，节点会在已完成的上下文压缩（Compact）处裁剪，目标保留最近约 10 MiB。只会删除保留记录不再引用的历史资源，工作区文件不受影响。操作完成后可查看裁剪前后的日志大小和移除的资源数；未超限或没有合适的边界时，会提示原因并保留历史。[托管对话](../workbench/hosted-conversations.md)会自动检查，无需运行命令。

无论 GC 如何设置，MAR Agent 都可按需通过 `thought` 记录值得后续复用的结论。思考区显示简短标题。工具事件会包含笔记内容；在 Code Mode 中，命令卡也会显示提交的代码，包括其中写入的笔记。不要在笔记中填写密钥等敏感信息。Compact 不要求先记录 Thought。

“使用资源 URL”需要系统设置总开关与模型开关同时开启：全局默认开启，模型默认关闭，修改对下一次执行生效。当前用于图片视觉输入：开启时通过固定的 24 小时签名 URL 提供图片，过期不续期，不参与图片水位 GC；关闭时近期附件和工具图片保留在有界内联窗口，跨轮次继续可见。开启自动回收时，内联图片与文本共用 GC checkpoint：检查时若历史图片编码载荷超过 7 MiB，可按最早顺序回收到不大于 5 MiB，保护最近两个成功模型轮次；文本 GC 时可顺带回收超过 5 MiB 的成熟图片。单次请求的内联图片编码载荷上限为 15 MiB。无论上下文回收设为关闭还是自动，超限时都会尝试越过保护期回收旧图，不丢弃本次新图；回收后仍超限时，请求不会发送。淘汰不删除附件或图片文件。图片附件仍保存为文件并提供路径；需要再次查看时，模型可用附件路径或当前会话的 `resourceId` 重新调用 `view_image`；释放提示会保留对应资源 ID。该工具每次返回图片尺寸，单张结果最多 3 MiB；较大图片可显式使用 `resize` 缩放或 `region` 查看局部，处理源文件最多 20 MiB。图片预算不包含文字和工具定义，不等于整个请求体大小。HTTP URL 与内联模式共用独立资源存储，关闭 URL 不关闭视觉能力。旧格式历史图片不再作为图像输入恢复，原文本与附件文件保留。图片策略要求节点支持资源输入能力。

每个模型都是独立连接。表单提供 **Codex**、**ChatGPT 套餐授权**、**X订阅 OAuth（实验性）**、**OpenAI Responses** 和 **Anthropic Messages** 五种连接类型。选择 Codex 后直接选择已有 Codex 凭据；模型 ID 始终手工填写或修改，不提供目录选项，也不要求该 ID 出现在所选凭据的实时模型目录中。切换凭据时已填写的模型 ID 会保留，展示名称仍可自定义。实时目录仅在“加载模型目录”批量导入时读取。Codex 使用固定服务地址，OpenAI Responses 与 Anthropic Messages 则分别填写 Base URL 和内联 API Key。新建模型的上下文 Token 默认 `256000`、最大输出 Token 默认 `32000`；切换连接类型保留模型 ID、Token 上限、能力、思考强度和用途等兼容字段。OpenAI Responses 与 Anthropic Messages 之间保留内联 API Key 和自定义 Base URL，仅默认地址随协议切换；临时切换到 OAuth 再返回也保留已填写的 Key 和自定义地址。OAuth 使用固定地址，不兼容的 OAuth 类型必须重新选择凭据。编辑已有模型时保留保存值，Key 不回显，留空保留已有 Key。目录导入优先使用上游明确提供的限制；缺失上下文 Token 时预填 `256000`，可在导入前修改，缺失最大输出 Token 时使用 `32000`（小窗口会收窄至严格小于窗口）。图片输入、会话标题命名、Code Mode、Hosted Web Search、Responses 续接、可选思考强度和默认思考强度都在模型表单中维护；所有 Responses 连接类型均提供传输选项。普通工作区会话和对话生成标题时，会按模型排序使用首个已启用“会话标题命名”的可用模型；没有模型开启时回退当前会话所选模型。默认思考强度始终必填；即使不向用户开放强度选择，MAR Agent 内部请求也会使用该默认值；Grok 未配置可选强度时，不向上游发送不受支持的 reasoning 参数。

在可管理模型的操作列选择 **复制**，会打开预填的新建表单，默认名称附加“副本”。可以修改配置、凭据和归属，选择 **保存** 后才创建新模型，取消不会写入。未替换的内联 Key 或兼容 OAuth 引用由 Server 安全复用，不向浏览器回显秘密。新模型使用独立配置 ID，追加到列表末尾，不继承共享授权和测试结果。复制仍须拥有源模型管理权，新模型的归属和凭据作用域在保存时重新校验。

Responses 模型（包括内联 API Key）可选择 WebSocket、HTTP/2 或 HTTP/1.1；X订阅支持 WebSocket 和 HTTP/1.1。选定传输失败时不会静默切换协议。HTTP 与 WebSocket 均可勾选服务端续接，切换传输保留勾选状态。只有开启续接的 HTTP 请求发送 `store:true`；未开启续接的 HTTP 和所有 WebSocket 请求均发送 `store:false`，不提供独立存储选项。开启 HTTP 续接时，首轮及引用失效后的完整回放也会请求上游保存响应，请考虑其数据留存政策。只在上游支持时启用续接。上游明确报告引用不存在或过期且尚未提交语义输出时，会在请求尝试预算内回退一次完整历史；鉴权、限流及无关错误不按引用过期处理。Adapter 重建或核心提示变化也会完整回放。HTTP 续接要求节点声明对应能力。Anthropic Messages 的多轮提示词缓存自动管理，无需该选项。

企业管理员在新增模型时可选择 **个人 / 组织** 归属。需要共享时，先创建组织模型，再通过授权入口共享给用户、组织或全企业；个人模型没有授权入口。编辑已有模型只回显归属，不改变归属；已有个人模型需要共享时，应按组织归属重新创建或导入。模型列表直接展示完整的可管理集合，不分页；编辑、测试、刷新和删除后会重新展示当前完整结果。

MAR Agent 不设置单次运行的累计 token 预算或模型往返轮次上限，也不会因累计用量强制收尾。长任务可在 Context GC 或 Compact 后继续；上下文容量检查、取消与模型请求超时仍然有效。模型服务商的套餐、账户及请求限制不受影响。

“工作”和“对话”中的分段标题和 [Info 详情](../workbench/conversation.md)会显示最近可用的 Latency 和平均输出 TPS。Latency 表示收到首个有效模型响应的等待时间；TPS 是端到端估算，不代表模型纯生成速度。估算包含网络和模型请求内的托管工具时间，但不含客户端工具时间。请求取消或缺少有效用量、计时数据时，不更新 TPS；同一次运行会保留上一个有效值。

在「设置 → 我的模型顺序」选择「调整我的顺序」，拖动或使用上下箭头，然后选择「保存排序」。同名模型会分别列出，名称后会标注“个人”或所属组织。仍然同名时，按组织路径、上游模型 ID 或短标识区分。让 Agent 为子任务选模型时，可以直接说列表中的完整名称，例如“用 Atlas（研发中心）做审查”。如果只剩一个同名模型，刷新后会恢复原名。若无法确认保存结果，请先刷新核对，不要重复提交。该操作不会影响其他用户、模型的默认顺序，也不会改变会话标题生成或模板候选。未被个人调整的新模型继续按默认顺序排在后方。在“模型”Tab 可调整你有权管理的模型的默认顺序，列表展示名称、连接类型、模型 ID、可用性、使用范围和测试状态，不展示凭据与 Responses 传输；Codex 传输仍可在模型编辑表单中查看和修改。删除模型不要求先禁用，也不会因当前正在使用而被阻止；已经开始的单次模型网络请求可自然结束，后续再使用该模型会按模型不存在失败。模型能力列仅用于查看。点击“调整排序”后拖动行首手柄，使用“保存排序”一次保存完整顺序并退出排序模式；“取消”会恢复调整前的顺序。

保存后选择兼容的在线节点，使用“测试”发送真实的最小模型请求；这不会创建工作区会话或运行。测试弹窗会保留结果、错误码、HTTP 状态、消息和请求 ID；若节点返回上游诊断，还会显示上游请求 ID、Content-Type、`Retry-After` 和有长度限制的纯文本响应正文。HTML 不会执行或渲染。再次测试或更换模型、节点会清除旧结果。列表和测试结果不会显示 API Key 或 OAuth Token；编辑时密钥留空表示保留原值。管理模型和管理所绑定的 Codex 凭据需要分别获得相应权限。

Codex (legacy) 和 ChatGPT 模型均提供 **速度 → 默认 / Fast / Ultrafast**。配置按 Responses 标准 `service_tier` 参数保存，适用于 HTTP 与 WebSocket 请求。存量 Fast 设置保留为 Fast，其余存量模型及新导入模型使用默认。可用性及额度消耗或费用由上游模型和账户决定，不支持时不会静默降级。独立 CLI 保留 `--fast-mode`、`--no-fast-mode` 兼容选项。

### 分析录音和视频

先[升级节点](../deployment/upgrade.md)。在新建或编辑模型时，按模型服务实际支持的输入勾选，保存后在下一次运行中生效：

- **看画面**：勾选 **图片** 和 **视频**。节点在本地抽帧，把带时间标记的图片发给模型。OpenAI Responses 和 Anthropic Messages 都可使用。抽帧可能错过短暂变化。
- **听声音**：使用 OpenAI Responses 且模型支持音频时，勾选 **音频** 可听录音；同时勾选 **视频** 后，Agent 可以按需单独读取视频音轨，或结合画面一起分析。只看画面时不用勾选音频。
- **使用原生视频**：仅当服务支持 OpenAI 原生视频工具时，才在勾选 **视频** 后选择 **使用 OpenAI 原生视频工具**。此时无需勾选图片。已启用视频的旧 Responses 配置保留原生方式；切换到本地抽帧时，请取消原生选项并勾选图片。

独立 CLI 用户可运行 `maragent models edit <id> --image --video --no-responses-native-video` 使用本地抽帧，将 `<id>` 换成模型配置 ID。改用原生工具时使用 `--video --responses-native-video`。用 `--audio`、`--no-audio` 控制音频，`--no-video` 关闭视频。

发送前确认可以把内容交给模型服务。添加音频或视频附件时，模型先看到文件引用。只有 Agent 调用音频读取工具（`audio_read`）或视频工具（本地 `view_video` 或原生 `video_read`）并获准后，模型才会收到相应内容。录音可能整段发送；视频按需提取画面、音轨或频谱图，不上传原视频。采样画面和音频使用有损压缩，不使用图片资源 URL。反复读取会增加流量和用量。

使用本地抽帧时，即使没有勾选 **音频**，也可以让 Agent 通过 `view_video` 把视频音轨的波形和频谱作为图片发给模型。例如：“先看全片频谱，再对照第 16 到 20 秒的画面，看看提示音和按键操作是否同步。”图上的时间从视频开头算起。提示音挤在一起时，请缩短查看区间。视频没有音轨时只能查看画面。

附加短录音或视频，或把大文件放在已授权的工作区，告诉 Agent 文件路径。例如：“先每两秒看一帧，找到报错位置，再放大检查前后三秒。”若提示超限，请缩短区间或降低帧率；旧片段已被回收时，可指定时间重新读取，请保留源文件。

节点安装时会自动安装 FFmpeg，无需单独安装。若解码器无法启动，请让节点管理员检查安装是否完整、节点是否有执行权限。若模型服务拒绝媒体请求，请改用接受该输入的连接，或取消相应勾选后重试。

## 会话长时间没有新回复怎么办？

如果会话仍在运行，先查看是否有工具正在执行或操作等待你确认。等待模型回复时，MAR Agent 会自动处理临时断线、服务过载和部分响应中断，不必重复发送同一条消息。每次模型请求连同重试最多尝试 5 次。

- **连续 3 分钟没有生成新内容**：取消当前请求。如果还有剩余次数，自动重试。
- **累计等待 5 分钟没有可见进展**：即使模型仍在内部推理，只要没有新的回复、推理摘要、工具调用等可见进展，MAR Agent 就会断开当前请求。若本步骤尚未因空白输入或无可见进展重试过，且还有剩余次数，保留已完成的上下文，重新连接并重试一次，从头计算这 5 分钟。同一步骤再次触发此超时或尝试次数耗尽时停止。
- **模型持续为 `run_code` 生成大量空白字符**：如果连续至少 1 分钟只收到大量空白字符，MAR Agent 会提前中断，不执行未写完的代码。连续出现这种情况时，含首次请求最多尝试 3 次。第三次仍触发保护时，直接报告空白输入超时，不再等满 5 分钟。

普通重连和空白输出不会重新计算这 5 分钟。执行本地工具和等待你确认的时间不计入。只要持续有可见进展，请求就不会因为总耗时超过 5 分钟而停止。

使用 Responses 模型时，重试会重新发送当前完整上下文，不沿用旧的服务端续接状态。WebSocket 会建立新连接，但会话和本次运行不变。用尽尝试次数后，错误提示会显示尝试次数、重试次数和最终原因。工具返回结果后发起的下一次模型请求或你发起的新运行从第 1 次开始计数。

**如果会话已因 `MAR_AGENT_MODEL_TIMEOUT` 停止**，请先核实上一步操作是否已经完成，尤其是写入文件或提交外部任务后，再在原会话中要求 Agent 从未完成处继续。反复超时时，可向管理员提供会话ID、出错时间和错误码。等待期间每满 1 分钟仍无可见进展，系统会记录一次不含正文的诊断信息。无需发送对话正文或密钥。

## 对话模型与辅助模型

模型表单默认勾选 **对话模型**。只有已启用且勾选此项的模型，才能出现在工作模式或对话的 Composer、Subagent 以及模板主模型候选中。取消勾选后，模型仍可用于专用 Compact、会话标题命名和输入预测；这些用途仍需分别配置并满足模型与凭据使用权。对话模型也可用于上述辅助用途，“启用”和“会话标题命名”开关保持独立。

MAR Agent 子会话的模型还必须勾选 **支持 Subagent**。子会话的模型选择只显示同时满足两种用途且当前可用的模型；没有符合条件的模型时，候选列表为空。主会话的模型选择不受此开关限制。

已有模型会保留对话用途，新建及目录导入也默认开启。修改不打断已开始的执行；后续发送、续作或显式选择不再具备对话用途的模型时会拒绝执行，请重新选择可用对话模型。历史记录不会删除。

## 输入预测模型

在 **管理 → MAR Agent 模型 → 高级 → Prompt Tab** 设置输入预测开关、模型和思考强度，不影响 Compact。功能默认开启但未预选模型；使用者仍须有模型使用权。可在 **设置 → 外观（Appearance）** 关闭输入预测；没有保存过偏好的浏览器默认开启。此功能仅用于工作模式，操作和数据范围见[输入预测](../workbench/composer.md#输入预测-prompt-tab)。当前账号无权使用预测模型或凭据不可用时，不显示预测栏。恢复权限不会改变个人开关。

## 专用 Compact 模型

系统管理员可在 **管理 → MAR Agent 模型 → 高级 → Compact** 配置启用开关、已有模型和思考强度。这是一份系统级配置，不在“系统配置”页面；企业默认优先选择根组织模型。默认关闭，关闭时继续使用当前会话模型整理上下文。保存只影响之后的运行，不切换当前正在执行的模型。

还需在当前执行模型的表单中勾选 **统一 Compact**，才会使用系统专用模型。此项默认关闭，新建、导入及未配置的存量模型均使用原模型 Compact；子会话按自身实际模型的开关判断，不继承父模型设置。专用摘要模型自身无需勾选。更改从后续执行生效；旧节点未声明支持该开关时保守使用原模型 Compact。

若升级后 Compact 面板提示已保存的配置无效，系统不会载入或迁移旧设置。有写入权限的系统管理员可以重新选择模型与思考强度并保存，也可保持专用模型关闭并保存。在此之前，会话继续使用当前模型整理上下文。

专用 Compact 模型只生成供后续会话使用的摘要，不会替代当前对话模型或执行工具。使用者仍须有该模型和凭据的权限。若模型不可用、输入超出限制或生成失败，系统会改用当前对话模型整理上下文；取消操作或达到整理时限则不会自动回退。摘要不会作为普通聊天消息显示。

MAR Agent 会在需要时整理较早的会话内容，尽量保留近期对话和工具结果。整理准备不会中断当前工作；容量不足时，会在下一次模型请求前压缩上下文。

手动整理不用等到上下文接近上限。在普通工作区中，等会话空闲、节点就绪且 **Compact** 可用后，点击会话底部的[上下文用量指示器](../workbench/context-and-plan.md)并确认。通过 SDK 指定自定义侧重点会重新生成摘要；工作台确认框没有这个输入项。

整理过程中，对话会显示“正在压缩上下文”，完成后显示“上下文已压缩”，不会显示摘要正文。Compact 会产生模型用量；整理后的上下文用量会在后续请求返回后更新。

## ChatGPT 套餐授权

“OAuth 凭据”Tab 在同一张表展示 **Codex (legacy)**、**ChatGPT 套餐授权** 和 **X订阅**。添加 ChatGPT 凭据时选择 **ChatGPT 套餐授权**，再选择浏览器当前电脑上的在线节点；该节点必须支持本机登录。打开本机登录入口，在 OpenAI 页面完成授权。选择远程节点无法接收当前浏览器的 loopback 回调，请取消并重新选择。

本机节点只作为临时登录器；最终凭据由 Server 保存和统一刷新。其他远程节点不需要参与登录，只要获授权就可共用该凭据。控制台只允许将 ChatGPT 订阅凭据添加为当前用户的个人凭据。重新登录也需本机节点，使用已签发的 client ID；取消或失败不会覆盖现有凭据。

模型使用固定的公开 OpenAI Responses 地址，不使用旧 Codex backend。支持 HTTP/1.1、HTTP/2 和 WebSocket；HTTP 与 WebSocket 均可启用 `previous_response_id`，在用户与工具多轮间增量续接；WebSocket 额外要求同一健康连接，重连或 Adapter 重建后回放完整必要历史。不支持以此凭据调用图片生成。可选 SOCKS5 同时用于节点登录、Server 刷新与目录，以及运行节点的模型请求。

身份登录成功但缺少套餐使用权限时，凭据会保留并明确显示“未授权”，不能加载目录或用于模型；请重新登录并授予套餐使用权限。该状态不等于 Token 失效，也不会自动改用 API Key 计费。新凭据不提供旧 Codex 私有用量查询，账户标识来自已验证身份；目录没有提供的上下文窗口需在导入时补齐。Token 不会返回管理页面。

在 ChatGPT 凭据的**详情**中选择**管理用量**，会在新标签页打开 [ChatGPT 设置 → 用量](https://chatgpt.com/settings/usage)，查看套餐或本应用的限制并调整可用设置；请确认 ChatGPT 当前登录的是该凭据对应的账户。收到 `subscription_sharing_usage_limit_exceeded` 时，聊天错误消息会用纯文字提示用量限制，以及需要打开的 `https://chatgpt.com/settings/usage` 地址，不提供额外按钮或链接交互；普通 429 不会被当作套餐额度耗尽。

## X订阅 OAuth（实验性）

在“OAuth 凭据”中选择“添加 OAuth 凭据”，类型选择 **X订阅 OAuth（实验性）**，填写名称和可选代理。打开显示的 xAI 授权页面并输入设备码；不需要选择本机节点。请确认授权页面与要绑定的账户后再同意。共享公共 OAuth 客户端可能显示 Grok Build 名称；是否允许推理取决于上游账户和订阅资格，付款金额或登录成功都不保证模型访问权。

代理格式为 `socks5://[username:password@]host:port`，特殊字符需要 URL 编码。Server 的设备码、Token 换取、身份查询、刷新、目录、额度和撤销请求，以及执行节点的模型请求，均使用这份配置；代理不可达时不会绕过代理重试。Server 和执行节点都必须能访问代理地址，远程节点上的 `127.0.0.1` 不是 Server 本机。打开 xAI 授权页使用浏览器自身网络，不继承此代理。创建后可在凭据编辑中修改或清除代理，可在详情中点击眼睛图标查看完整 URL；请勿公开截图中的代理密码。

登录成功后可以加载模型目录导入，也可以新建 Grok 模型并选择已有凭据、填写模型 ID。模型推理固定使用 `https://cli-chat-proxy.grok.com/v1`，提供 WebSocket 和 HTTP/1.1 SSE 传输选项，新建与目录导入默认 HTTP/1.1 SSE，编辑时可切换传输；Responses 续接默认关闭，此时两种传输均发送完整历史；两种传输均可手动开启 `previous_response_id`，实际支持由上游及账户决定，开启不代表兼容性保证。订阅代理的传输与续接支持不作保证；引用不存在时会回退一次完整历史，其他失败保留错误诊断。不提供速度档位、HTTP/2 或图片生成。仍使用 X 订阅 OAuth 凭据，不要求开发者 API Key；目录、身份与额度查询继续使用订阅代理。升级 Server 时会自动将误配置为开发者 API 地址的订阅模型迁回订阅代理，保留其他配置并清除旧测试状态。Hosted Web Search 可在模型表单开关，新建和目录导入默认开启；已有模型保持原配置，需编辑勾选并保存才会开启。重新导入会创建独立模型，不修改已有模型。执行节点必须支持新的 Responses 参数能力，否则需要升级节点。

在凭据详情中点击“查询用量”，可手动查询本周期已用/剩余百分比、周/月周期、重置和查询时间，以及单独列出的额外美元余额。缺失值显示“—”，不是 0 或无限；不推算剩余 Token，不展示不存在的 Token 统计。查询失败不代表推理不可用；用量不会自动轮询，关闭详情会清除结果。上游可能存在额外付费余额，MAR 不自动充值或更改计费设置，也不保证订阅调用永不产生额外费用。

Token 由 Server 保存并自动刷新，执行节点只取得短期访问凭据；失效时可重新登录。删除未被模型引用的凭据会尽力撤销上游 refresh token，撤销失败会明确提示。此接入依赖可能变化的订阅代理协议，不建议用于要求稳定 SLA 的生产任务。

## 配置 Codex 凭据与模型目录

所有 OAuth 凭据共用 256 条、总计 4 MiB 的上限。任一上限达到时，请先移除不用的凭据再授权。若所有者已不存在，系统管理员可在“OAuth 凭据”中选择“清理无主凭据”。先解除模型和连接器的引用，包括已禁用的配置。停用账号仍保有凭据。清理只删除本地记录，如需撤销授权，请另到服务商处操作。

在「管理 → MAR Agent 模型」中，所有用户都可以在「模型」中管理自己的个人模型，在「OAuth 凭据」中查看自己有权管理的凭据。在控制台添加订阅凭据时，只能创建当前用户的个人凭据，管理员也不例外。个人凭据仅所有者可见、可管理。选择“添加 OAuth 凭据”并选用“Codex (legacy)”，填写名称和可选的 SOCKS5 代理后开始设备登录；该代理仅用于 Codex OAuth 请求、模型目录请求，以及引用此凭据的 Codex 模型请求。系统显示设备码和验证页面，并按服务端间隔自动轮询；等待期间也可选择“刷新登录状态”立即查询一次。只有登录成功、Token 交换及账户校验完成后才保存凭据。取消、失败或过期的登录不会创建凭据。

**升级前**，请备份数据库并检查哪些配置依赖组织订阅凭据。升级时，这些凭据会自动转为内置 `admin` 账号的个人凭据，重名时追加数字后缀。已有个人凭据不变。迁移后，原组织管理员不再凭组织角色管理这些凭据。模型和连接器的授权名单不变。如配置不可用，请联系 `admin` 检查凭据和代理权限，必要时重新绑定。

凭据列表和详情分别展示当前 access token 的到期时间和 ChatGPT 上游给出的最早可刷新时间；未知的最早可刷新时间显示“—”，这两个时间都不表示 refresh token 到期。refresh token 仍有效且授权正常时，Server 会自动在临期换码；长时间运行任务的节点也会自动续取访问令牌和运行票据，不依赖下一次模型调用。暂时失败或返回的令牌仍临期时有界重试；持续断线或凭据失效仍需恢复连接或重新登录。手动刷新可以提前请求换码，是否成功以上游响应为准；自动续期仍遵守最早可刷新时间。真正换码成功后，列表和当前详情立即显示新的到期时间、最早可刷新时间与最近刷新时间。操作列提供“详情”“编辑”“测试”和“删除”。选择“编辑”可修改名称和 SOCKS5 代理。编辑和重新登录均保留原有归属。详情会单独读取并显示所选代理的名称或状态，自定义 SOCKS5 地址默认隐藏，并提供刷新、重新登录、查询用量和加载模型目录。选择“查询用量”后，页面显示总 Token、上一日用量、连续 7 个自然日 Token 合计、当前限额窗口的已用百分比、重置时间、本次查询时间；上一日的具体日期与 UTC 偏移以小字显示在用量数值下方。即使昨日没有统计桶，也显示该日期，用量显示为“—”且不回退到更早日期；最新桶若为当地当天，仍不计入 7 天合计。统计日按 `America/Los_Angeles` 换日：夏令时为 `UTC-07:00`（UTC+8 的 15:00），冬令时为 `UTC-08:00`（UTC+8 的 16:00）。系统不会自动轮询，关闭详情后也不会保留完整代理串或用量结果。被模型引用的凭据必须先解除引用才能删除。页面不会展示自定义元数据、已导入模型数量、access token、refresh token、ID token、上游原始用量响应或 FedRAMP 标记。

选择“加载模型目录”会实时读取该凭据可见的 Codex 模型。页面逐项显示系统支持的思考强度（包括 `ultra`）、目录提供或系统归一化后的默认强度，以及真正未知的上游强度。勾选要导入的条目；只有上游未提供上下文窗口时才需要补齐，缺失最大输出不会生成输入项。目录不提供可用状态开关，导入后的模型默认启用并采用目录默认强度；传输方式和 Responses 续接等设置统一在模型视图中调整。Codex 和 ChatGPT 每次从目录导入都会创建新的独立模型，即使凭据、上游模型 ID、展示名称和归属完全相同。已有模型和授权保持不变；新模型使用导入默认配置，不继承已有模型的设置或授权。目录发生变化时页面会要求重新确认。

## 配置使用授权

个人模型只对所有者可见，不能授权给他人。系统管理员也不能管理其他人的个人模型。要共享模型，请创建组织模型。在「模型」中查看「使用范围」：

- 向“整个企业”授权后，模型成为公共模型。
- 未向整个企业授权时，可分别授权给用户或组织，模型保持受限。
- 新建组织模型默认为「受限」。管理组织模型不代表可以使用它。

**授权前**，请确认用量和节点的信任范围。调用会消耗所绑定账号的额度，执行节点会收到运行凭据。只向使用可信节点的用户授权。

有授权管理权限的管理员可在组织模型行点击「授权」，查看、添加或撤销授权。模型使用权不包含凭据管理权。

新会话只列出你有权使用的已启用对话模型。子 Agent 还要求模型启用「支持 Subagent」。

禁用模型后，后续新会话、消息和会话命令会被拒绝。撤销授权、模型改绑或解绑凭据、凭据失效后，旧票据无法再获取运行凭据；节点已经接收且不再需要解析凭据的工作不会被强制中止。再次打开已有 MAR Agent 对话时，如果原模型已不在当前可用目录且目录仍有模型，Web 会自动保存目录中的第一个模型，并把思考强度切换为该模型的默认值；目录为空时不会切换到其他 Agent。模型可直接删除，无需先禁用或等待活动任务结束；已经取得配置的执行可继续，后续解析该模型将按不存在失败。

## 会话与权限

下一步明确时，MAR Agent 可以直接开始工作。处理较长的任务时，它会按需汇报阶段进展、关键发现、方向变化或阻塞。进度消息显示在对话中，不逐条播报命令，也没有固定频率。需要调整当前任务时，参见[对话输入与运行中补充指令](../workbench/composer.md)。

节点提供 **Auto** 和 **完全访问（Full access）**。新建普通工作会话默认 Auto；已有会话保留保存的档位，进入目标模式不会把 MAR Auto 自动升级为完全访问。独立 SDK/CLI 仍默认 Full access，对话保持原有隔离与权限策略。

Auto 由当前模型判断。普通工程操作直接继续；用户已经明确授权目标、范围和重要影响的操作也直接继续，不因操作敏感而重复确认。只有实质性的授权问题仍未解决才 ask；deny 仅用于仍然有效的禁止或无法合理控制影响的极端危险。换工具、重试、分轮或委派不改变已有授权；范围或影响实质改变、用户撤回授权时才重新判断。

通过搜索发现的工具与其他工具遵循相同的权限规则。

Code Mode 由模型优先在外层 `run_code` 整体声明 ask/deny。内部 deny 只拒绝该次工具调用，在结果 `data` 中返回 `error: MAR_AGENT_PERMISSION_DENIED` 和简短 `message`，不抛出 JS 异常或结束整段代码；后续依赖步骤应先检查返回结果。该工具仍记录为失败，其他异常保持原有处理方式。

需要确认时，工作台会显示审批卡，其中包含操作原因、命令或代码、工作目录和到期时间。点击允许后才会执行；每个请求分别确认。10 分钟内未决定则请求过期且不会执行；拒绝、过期和模型拒绝只影响该次调用，不会自动重试或绕过用户拒绝。已取消、决定或过期的请求不能再执行。目标模式与自动化沿用节点现有策略。独立 SDK/CLI 没有在线审批入口时会停止，后续新指令不会重放旧调用。

使用 [Steer 补充消息](../workbench/composer.md)时，已接收的消息会撤回仍在等待确认的前台调用。原卡片标记为「已撤回」，旧调用不执行；当前这轮会在工具批次结算后继续处理新消息。普通排队消息不撤回审批，已经作出的允许或拒绝也不受影响。

**Auto 不是操作系统沙箱，也不是独立安全审查器。** Full access 不执行 Auto 的操作判断；两种档位都会遵守节点的路径和资源限制，并使用节点服务账号的实际权限。请使用低权限专用账号，并限制其工作区和主机权限。

**在组织共享节点的普通工作区中，发送前请检查消息是否包含敏感信息。** 企业版 Server 可在[操作审计](../administration/audit.md)中保留已接收的用户消息正文，包括首条和后续消息。获授权的管理员可在单条事件详情中查看正文。个人节点和对话不记录这类正文，审计也不保存 Agent 回复。

普通工作区的原生会话历史保存在节点服务账号的 `~/.mar/agent/sessions/`。MAR Agent 支持计划、Compact、提问、MCP、图片和子 Agent。每个子 Agent 有独立会话和历史；默认列表只显示你的根会话。子 Agent 最多支持根会话、子会话和孙会话三层。

Agent 会按需加载技能，通常不必在提示中指定名称。同名时优先使用工作区版本，其次是用户级和内置版本。[技能](../workbench/skills.md)提供操作指引，但不能更改工具权限或节点访问限制。

### 命令执行环境

如果同一条命令在你的终端能运行，在 Agent 中却找不到，请先检查**节点服务账号**的环境。`run_command` 默认在每条命令启动时读取该账号的登录配置，而不是浏览器用户的配置。对话只能读取隔离环境中的文件。

Bash 按顺序读取 `~/.bash_profile`、`~/.bash_login`、`~/.profile` 中第一个可读文件。`BASH_ENV` 未设置或为空时还会加载可读的 `~/.bashrc`。PowerShell 默认加载自己的启动配置。

需要跳过启动配置时，可让 Agent 使用 `run_command({ command: "…", login: false })`。若命令找不到工具，请先确认该工具在节点服务账号的 `PATH` 中；一次命令里的环境变量更改不会写入节点或后续命令。

### 子 Agent 高级控制

MAR Agent 可通过 `agent_start`、`agent_send`、`agent_wait`、`agent_stop`、`agent_list` 和 `agent_view` 协作。每个子 Agent 使用独立会话；默认最多支持根会话、子会话和孙会话三层。子会话还要求所选模型已启用对话和 Subagent 用途。其他 Agent 可通过 [marctl](../operations/marctl.md) 管理获授权的会话。

`agent_start` 需要非空标题和文本任务，立即返回 `agentId`，不等待任务完成。默认创建子会话；`relation: "peer"` 创建不会自动汇报的独立会话，需用返回 ID 显式发送消息或等待。`agent_send` 可发送消息、更新持续目标 `goal`，或对获授权会话的待处理审批作决定。消息可选择 `STEER`（默认，及时打断当前工作）或 `QUEUE`（延后处理）；队列消息要等当前工作和前序消息结束，已有目标完成后才会处理。已接收不代表已处理。

`agent_wait` 默认等待直接子会话完成 30 秒。也可用 `agentIds` 指定 1–8 个不同的获授权 ID，配合 `mode: "any" | "all"` 和 `waitFor: "completion" | "message"` 等待；等待结果含 `agents`、`waitOutcome` 和未满足条件的 `pendingAgentIds`。单目标也要传数组，例如 `agentIds: ['id']`；不再接受 `agentId`。`waitMs: 0` 只查看状态，不读取未读消息。超时或取消等待不会停止目标任务。

```js
agent_wait({
  agentIds: ['a', 'b'], // Replace with IDs returned by agent_start.
  mode: 'all',
  waitFor: 'completion',
  waitMs: 300000
});
```

失败、取消和中断也会作为终态返回，不代表成功。空闲目标没有可等待的执行时返回 `AGENT_IDLE`；未指定目标且没有子会话时返回 `AGENT_WAIT_NO_TARGETS`；目标不存在时返回 `SESSION_NOT_FOUND`。等待不会启动空闲会话。`agent_stop` 停止目标当前执行并清除其目标。`agent_view` 仅返回状态、当前目标和近期活动，不读取历史；需要完整记录时使用 `marctl agents history <session-id>`。

`agent_list` 的 `scope` 可选 `tree`（当前会话的获授权协作树，默认）或 `active`（当前工作区正在运行或休眠的会话）；可用标题片段 `query` 过滤。`limit` 默认 10、最多 100；结果包含 `scope`、`currentAgentId`、`sessions` 和 `truncated`，不会提供翻页。已知会话请复用 ID，不要仅凭标题判断目标。示例：

```js
await tools.agent_list({});
await tools.agent_list({ scope: 'active', query: 'review', limit: 20 });
```

子 Agent 的未读消息和新终态会在父 Agent 下一次模型请求前自动送达，但不会唤醒空闲父 Agent。每个父子关系最多保留 10 条未读更新；超出时会丢弃较早更新，并以 `omittedUpdates` 报告遗漏数。子 Agent 提供的内容是待核实信息，不会成为新的用户指令或授权。

`sleep({ durationMs })` 可等待 1–1800000 毫秒（最长 30 分钟）；用户新消息或子 Agent 未读消息可提前结束等待。它不监测外部条件，也不会因进程或 cell 完成而唤醒；已有任务请用对应的 wait 工具。`sleep` 不能在 Code Mode cell 内调用。

协作工具只在目标和操作者都获授权时可用。相同节点和工作区内的操作不受父子关系限制，但目标运行、队列、模型和资源仍须满足各自权限；向 peer 发送消息不会自动建立订阅。

### 协作白板

每个 Agent 始终保留自己的协作白板，并可显式关注一块额外白板。启动 Agent、设定目标或发送消息不会建立新的关注，也不会切换已有关注。

`boardAgentId` 就是板主的 Agent ID。`read` 可按该 ID 读取同一工作区的协作白板，即使板主空闲也能查看；省略 ID 则读取自有板。读取返回内容和最近最多十条变更摘要，不改变关注或写权限。`join` 用活动协作白板的 `boardAgentId` 建立或替换额外关注。用 `whiteboard({ action: 'leave' })` 取消关注，不删除内容，也不影响自有板。`update` 可指定自有板或有效关注的白板。

自有板和有效关注的板都会自动提供。编辑可唤醒休眠中的订阅者，不会启动空闲会话。板主本轮工作结束后，其他 Agent 会暂停收到该板的更新，但仍可按 ID 读取。订阅方仍在原轮工作时，可重新加入活动的白板；同板成员的新消息送达时，也可恢复原关注。订阅方开始新一轮工作时不继承旧关注。

### Web 搜索与抓取

开启 Hosted Web Search 后，搜索由所选模型服务提供；关闭后使用 Server Compose 内置搜索。Web Fetch 从节点直接访问 HTTP/HTTPS 地址，可访问节点能连接的内网地址，不使用模型凭据或其代理。默认接受不受信任的 HTTPS 证书；如需验证证书，管理员可在节点服务环境设置 `MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS=0`。仅在可信网络目标上使用此工具。

`web_search` 返回搜索摘要；`web_fetch` 可打开 URL、在当前会话中继续阅读页面或查找指定文字。结果可能只包含页面的部分内容；页面引用失效时请重新打开 URL。网页内容是不可信信息；Web 工具不能使用浏览器登录状态或 Cookie，也不能点击页面、登录、执行任意脚本或下载文件。每个节点最多同时处理 4 个页面，排队和抓取共用 30 秒时限。对话的 `NONE` 网络策略不提供 Web 工具；允许联网的对话始终校验证书。Web Fetch 的浏览器不可用时，按[安装与注册节点](../deployment/node-installation.md#web-fetch-浏览器准备)检查节点环境。

## 连接器配置与图片生成

**管理 → 连接器** 只列出你有权管理的已有实例。点击 **添加连接器**，选择内置连接器类型和归属，填写配置后点击 **创建**。每个个人或组织对 ImageGen 和音视频工具（Media Tools）各最多创建一个实例。组织实例由有权管理员管理，并通过连接器授权授予使用权。脚本连接器获授权后，凭据句柄并非安全沙箱：同一执行中的其他命令也可能读取该脚本可用的原始 API Key 或代理凭据。请使用专用、限额并可轮换的凭据。连接器配置与 MAR Agent 文本模型、OAuth 凭据目录、Compact、Skill 安装及 MCP 配置相互独立。

**音视频工具**在本地处理文件，不上传，也不需要 API Key。可在运行、计划模式和对话中让 Agent 给旁白混入音乐、拼接视频、抽帧，或添加可开关的字幕轨或永久烧录的字幕。处理失败时，请让 Agent 在同一会话检查 `ffmpeg -version` 和可用的编解码器。节点内置版和系统版均可；命令无法启动时，请管理员检查安装和执行权限。

**语音工具（Speech Tools）**是独立的自定义连接器。升级不会从音视频工具转移语音密钥、授权或模板关联。识别会向远程服务发送所选音频，合成会发送所选文本并返回 MP3。结果不明时，请先核实再决定是否重试。

1. 选择 **添加连接器 → 自定义连接器**，选择归属并上传可信的 `speech-tools.zip`。核对配置后再启用。
2. 在 **Provider** 中选择服务，再选识别模型、合成模型和默认音色。按需填写识别、合成各自的 API Key，可选择 SOCKS5 代理。切换服务商并保存后，旧密钥和代理不会保留。启用实例，检查目标开关并等待同步。
3. 让 Agent 列出可用模型或音色。查询只读取本地设置，不生成音频。可为单次任务指定模型或音色。需要时间戳时，说明要按词或按段输出 JSON；默认模型为 `gpt-transcribe` 时，为本次识别选择 `whisper-1`。若无法获取时间戳，请换用支持的模型或改为纯文本。

在对话中使用时，请管理员在[对话模板](../administration/conversation-templates.md)中分别关联需要的实例并发布。语音工具查询列表也需要模板允许联网。若旧节点仅支持运行模式，请管理员[升级节点](../deployment/upgrade.md)。

编辑时，已保存的 API Key 不会回显，留空即可保留。只有能管理该实例的用户才能编辑已保存的 SOCKS5 代理。自定义地址默认隐藏，点击眼睛图标可查看，不修改即可保留；如需更换，请全选后输入完整地址。对于可选代理，选择 **不使用代理** 并保存即可移除代理。列表和详情不显示密钥或代理地址。

关闭“启用”会停用所有节点和工作区上的该实例。只关闭“默认启用”时，仍可在指定节点或工作区单独开启。默认启用不代替授权。

新建时切换归属会清空已输入的密钥、代理和凭据选择。**ImageGen** 使用 OpenAI API Key 或 Codex OAuth。API Key 可配置 SOCKS5 代理；使用 Codex OAuth 时，选择自己可管理的 Codex 凭据。组织实例也可以选择自己的个人 Codex 凭据。图片请求会消耗所绑定账号的额度，请仅授权给使用可信节点的用户。切换认证类型会丢弃不适用分支的草稿。若原配置已不受支持，请重新选择认证方式并提供相应凭据。

在节点或工作区详情的 **启用设置** 中选择 **默认**、**开启** 或 **关闭**。选择 **默认** 时，工作区跟随节点，节点使用实例的默认值。这些设置不改变实例参数或授权。共享目标不列出个人实例，但你的个人图片生成默认配置仍可覆盖同层的组织配置。若 **最终状态** 为 **已被覆盖**，该实例不会生效。实例已停用、未授权或节点尚未安装连接器时也无法使用。

内置和自定义连接器在等待更新、更新中或更新失败时，仍可使用节点上的原版本。发布新版不会让旧版失去已授权的凭据访问权限。如果旧版无法处理当前配置，请在节点或工作区详情查看 **节点同步**，确认更新成功后再试。

运行准备按用户授权、目标范围和覆盖解析每个连接器；同一连接器先比较开启层级（工作区>节点> 默认），同层按个人 > 下级组织 > 上级组织选择。如果还剩多个没有上下级关系的组织，系统选用组织 ID 最小的实例，其他开启的实例显示为“已被覆盖”。自定义连接器按清单 ID 比较，不会覆盖内置连接器。目标连接器不可用或工具调用失败时，不会改用另一个归属、Provider 或 API；其他可用连接器和文本任务仍可继续。ImageGen 的 `cr-imagegen-imagegen` Skill 提供使用指引，Agent 只在用户请求或明确授权时生成或编辑图片。

每次生成或编辑只输出一张静态 PNG，不支持生成或编辑 GIF；已保存的 GIF 仍可查看。OpenAI 可请求透明背景，实际支持取决于模型。

<a id="自定义-zip-与用户-api-key"></a>
<a id="custom-connector-development"></a>

### 自定义连接器开发与发布

**业务操作直接加载对应的 Skill，排障时才查看连接器详情。** 以 Office 为例，Agent 在目录中看到连接器和业务 Skill 的摘要后，按需选择入口：

- 处理 PDF：`skill_load({name:"cr-office-pdf"})` 加载 `skills/pdf/SKILL.md`。它的 `baseDirectory` 指向包内的 `skills/pdf/`，PDF 脚本放在该目录的 `scripts/` 中。
- 排查环境问题：如果连接器标有 `[details]`，用 `connector_load({name:"office"})` 加载根 `SKILL.md`。此时 `baseDirectory` 指向包根目录。检查环境时用这个路径运行 `node "<baseDirectory>/scripts/check-env.mjs"`，不要用 PDF 的目录。

两个工具加载成功时都只返回 `{"success":true}`。Agent 在下一次模型请求中收到正文和 `baseDirectory`，加载说明不会执行脚本。

**新连接器要提供根 `SKILL.md`，无需另建 `skills/ops/`。** 根说明和业务 Skill 都先写 YAML 文件头，用 `name` 标识名称，用 `description` 说明用途和适用场景，再写 Markdown 正文。按需在各自目录下放置 `scripts/`、`references/` 和 `assets/`。

- 根说明的 `name` 和 `connector_load` 都使用来源 ID，即上传前 `connector.json` 中的 `id`（如 `office`），不是安装后的包 ID 或实例 ID。清单中的 `description` 介绍整个连接器。
- 系统自动发现 `skills/<name>/SKILL.md`。业务 Skill 的 `name` 填目录名（如 `pdf`），安装时系统会加上 `cr-<来源ID>-` 前缀。旧包没有根说明时，仍可直接使用业务 Skill。

自定义连接器无需声明运行模式。即使旧包的 `scenes` 只写了 `RUN`，也能用于计划模式和[对话模板](../administration/conversation-templates.md)。对话中，若脚本需要读取配置、凭据或访问外部服务，请先核对模板的网络设置。

包根 `scripts/` 只放环境安装、检查和诊断脚本。业务脚本放在 `skills/<name>/scripts/`。在各自的 `SKILL.md` 中写明解释器、参数、输入和输出位置。运行前先确认节点或对话沙箱中有相应解释器，将 `<baseDirectory>` 替换为对应说明的实际目录，保留路径引号，工作目录仍为工作区。

打包不会运行脚本，也不会向 `PATH` 注册命令。普通脚本无需写入清单。若要读取运行配置或凭据，在 `connector.json` 的 `scripts` 中声明绑定：`file` 始终相对包根目录，`name` 是绑定名，`credentials` 只列脚本所需的凭据名称。

新连接器的根 `SKILL.md` 应简明、可独立使用。说明功能和入口；无额外依赖时明示即可。有依赖时按功能列出必需和可选的软件、资源、解释器版本、Python 和 npm 包，给出在执行节点上安装和验证的简短示例。排障时只报告已确认的缺失项及受影响的操作。

同步连接器不会安装依赖。普通工作区中，只有你明确要求安装时，Agent 才可在已有权限内安装。对话不提供安装服务，缺少依赖请联系节点管理员。

**节点管理员**只需在执行节点上准备一次依赖。个人工作区共用 `$HOME/.mar/packages`。独立软件放入 `apps`，在 `bin` 提供相对链接或启动脚本；Python 模块使用 `python/<主.次>`，CommonJS 包使用 `npm/node_modules`。MAR Agent 在已有搜索路径末尾追加目录，不改登录配置。`PATH` 依次追加 `bin`、`python/<主.次>/bin` 和 `npm/node_modules/.bin`；`PYTHONPATH`、`NODE_PATH` 和 `XDG_DATA_DIRS` 分别追加匹配版本的 Python 目录、CommonJS 目录和 `share`。可用 `echo "$MAR_PACKAGES_HOME"` 查看本轮根目录。原生 ESM 导入不查找 `NODE_PATH`。LibreOffice、Pandoc 和字体等优先使用系统软件包。

共享 Python 依赖是办公等任务的默认环境，按节点服务的 Python 版本选取，可能与项目不同。项目可自行使用 venv、uv 或 Conda。激活虚拟环境不一定会清除 `PYTHONPATH`；需要隔离时可在项目命令中覆盖或移除它，例如在 POSIX Shell 中运行 `env -u PYTHONPATH .venv/bin/python main.py`，或在 PowerShell 中运行 `Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue; .\.venv\Scripts\python.exe main.py`。

Linux 上，对话优先使用 `/opt/mar/packages`。仅当该入口不存在时，才使用节点服务账号的 `$HOME/.mar/packages`。两处依赖不合并。只有本轮使用已授权模板连接器时，沙箱才会在 `/runtime/packages` 下只读挂载依赖子目录，不会挂载整个主目录。可用 `echo "$MAR_PACKAGES_HOME"` 检查挂载结果。

使用个人目录时，从主目录到依赖目录和命令目录不能使用符号链接，目录须归服务账号或 root 所有，且组和其他用户不可写。多人共享节点时，建议将审核过的依赖发布到 `/opt/mar/releases/<版本>`，让 `/opt/mar/packages` 指向该版本。发布树及其父目录须归 root 所有，组和其他用户不可写。旧版本保留到活动执行结束。依赖目录中不要存放凭据或用户文件。

在 **管理 → 连接器 → 添加连接器** 选择 **自定义连接器** 和归属，选择 ZIP 安装包并点击 **创建**。安装后自动打开配置；如果版本已变更，请先核对版本再手动编辑。取消配置仍保留停用的待配置实例，可稍后编辑。

新安装的实例未启用，**默认启用** 也处于关闭状态。启用前请核对来源和脚本，脚本能访问工作区和本次执行可用的凭据。在 **编辑** 中打开 **启用**，然后选择：

- 要让有权使用此连接器的目标自动继承，打开 **默认启用**。个人包仅适用于自己的个人节点和工作区。
- 要限定使用范围，保持 **默认启用** 关闭，在指定节点或工作区详情中选择 **开启**。

保存后在目标详情中核对 **最终状态** 和 **节点同步**。工作区设置优先于节点设置，明确选择 **关闭** 可覆盖默认启用。

新版本会沿用原来的归属、配置、凭据、授权和启用范围。请在上传前核对来源和脚本。在列表中找到要替换的连接器，点击 **更新版本**，选择新版 ZIP，再点击 **更新版本** 即发布。节点同步后，新任务就能使用新版本，无需再次编辑或保存。若未收到结果，请刷新列表核对版本后再决定是否重试。

通过网页安装不需要用户 API Key。如需从外部调用 MAR API，可在 **设置 → 个人 API Key** 创建一把 Key，按需勾选唯一的「连接器管理」权限（查看、上传、更新发布、修改配置和删除），设置有效期或长期使用。轮换会立即使旧密钥失效。创建或轮换后，密钥只显示一次，请在关闭弹窗前点击右侧的复制按钮，将密钥保存到秘密管理器。密钥泄露时请立即撤销，撤销后该 Key 将从列表中消失。每把 Key 可操作本人当前有权管理的多个包，不能管理其他 Key、读取运行密钥或代替节点注册令牌。

下面的示例使用 POSIX Shell、`zip` 和 `curl`。在空目录 `hello/` 中将下列内容保存为 `connector.json`，然后从该目录打包：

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

检查 `hello.zip` 后再上传。将 `MAR_SERVER` 设为服务器的 HTTPS 地址，安全注入 `MAR_USER_KEY`，不要把 Key 写入包、提示词或日志。第一条 `curl` 命令上传并发布，第二条查询列表。若上传结果不明，先单独查询列表，核对来源 ID 和版本再决定是否重试。

```sh
base="$MAR_SERVER/api/connectors/uploads"
curl --fail -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base"
curl --fail -H "Authorization: Bearer $MAR_USER_KEY" "$base"
```

默认个人；组织上传在 POST 地址后加 `?organizationId=17`（替换为实际 ID）。更新时递增三段数字版本、重新打包，用 `curl --fail -X PUT -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base/$instanceId"`，`instanceId` 来自上传回执或列表。上传即发布。更新只替换包，保留配置、密钥、授权和目标设置，不兼容的配置格式会被拒绝。

使用同一 Key 请求 `GET /api/connectors/instances` 获取修订号，`PATCH /api/connectors/instances/:id` 可提交 `{"expectedRevision":1,"expectedVersion":"1.0.0","configVersion":1,"config":{},"enabled":true}`（替换为当前值）。示例只启用实例。要同时默认启用，在请求中加入 `"defaultEnabled":true`；省略此字段会保留原设置。省略已有凭据字段表示保留。使用用户 API Key 不能读回凭据或代理。`DELETE /api/connectors/instances/:id` 提交 `{"expectedRevision":1}` 删除该实例及其自定义包、授权和覆盖。

ZIP 和解压后文件总量各不超过 10 MiB，最多 1024 个文件。清单放在根目录，可保留 README、LICENSE、参考文档和脚本等配套资源。上传时至少要有根 `SKILL.md` 或一个业务 Skill；这是兼容旧包的最低要求。禁止宿主入口、Tool、Codex 或打包秘密。可声明 `credentials`，静态密钥字段须只写，脚本列出所需名称。代理字段使用 `format: "socks5-url"`、`writeOnly: true` 和 `SOCKS5_URL` 绑定，不设默认值。凭据别名不能与其他只写字段重名。

`configSchema` 可直接声明扁平 `properties`，或用 `oneOf` 为每个选项声明一份完整表单，不要混用。各分支须用同名必填的公开字符串字段区分，`const` 非空且各不相同，`x-labelKey` 作为选择器标题。模型、音色等列表用 `enum` 声明，`default` 从列表中选。每个分支都要声明绑定的秘密字段。切换分支会重置已保存的设置，请同时提交新凭据。

问候脚本只输出 `hello`，不需要句柄。若后续添加了运行配置，在清单中声明 `"scripts": [{"name":"hello-greet","file":"skills/greet/scripts/hello.sh"}]`。节点按绑定名提供 `NODE_CONNECTOR_HELLO_GREET_HANDLE`。只启用可信代码，同一次执行中的其他进程也能利用句柄读取凭据原文。只把句柄作为 Bearer 令牌发送给 `NODE_CONNECTOR_ENDPOINT`：`GET /config` 返回非秘密配置，`GET /credentials/<name>` 返回一项已声明且已绑定的凭据。不要打印句柄或密钥、跟随重定向或将秘密写入包内。

## Code Mode 工具编排

启用 Code Mode 后，状态行上方显示最近一次代码调用的目标，直到下一次调用或本段工作结束。没有说明时以状态行为准。目标不代表执行成功，展开“命令”可查看每次调用的状态和原始代码。`wait <目标>` 表示等待已有任务，不是再次执行。展开“思考”可查看公开的思考内容。

`run_code` 使用 JSON 参数，例如 `{"activity":"验证计算结果","code":"observe.text(1);"}`。`activity` 是必填的简短行动说明，`code` 是 JavaScript 源码。`apply_patch` 使用 `input` 传入完整 Patch 文本，`tools.apply_patch({ input: patchText })` 也采用同一字段，新调用不再接受 `patch` 字段。`apply_patch` 以 freeform 形式提供时，直接发送正文，不添加 JSON 包装。字段缺失或类型错误会指出缺失字段或预期与实际类型，不回显参数值。历史回放保留已完成工具调用的原始参数，不会再次执行这些调用。

六个 Agent 协作工具均支持直接调用和 Code Mode 内的 programmatic 调用。启用 Code Mode Only 后，它们通过 cell 使用，不额外保留双入口展示；子 Agent 自身按所选模型的配置使用 Code Mode。

**Code Mode** 默认关闭。管理员可在模型配置中开启；当前运行环境也必须支持。主 Agent 和子 Agent 分别使用所选模型的设置。开启后默认启用 **Code Mode Only**：可编排的工具通过 `run_code` 调用；仅支持直接调用的工具仍使用原入口。关闭 Code Mode 会恢复直接调用。此模式只改变调用入口，不扩大权限；既有授权、工具权限和节点安全限制仍然生效。更改从下一次执行开始生效。

在 Code Mode 中，通过 `tools.run_command` 启动命令；用返回的 `processId` 调用 `tools.run_command_wait` 等待或控制进程。用 `cellId` 调用 `run_code_wait` 等待或取消 cell。不要混用两类 ID。等待同一进程的新 `poll` 会接管旧等待；旧等待返回 `waitOutcome: interrupted`、`reason: superseded`，但不会停止进程。

开启 Code Mode 时，在 cell 中用 `tools.apply_patch({ input: patchText })` 提交补丁；关闭时直接调用 `apply_patch`。

要把多行命令、脚本或补丁原样传给工具，可以在 `run_code` 中把 Heredoc 原文块当作字符串使用。可以赋给变量、直接传给函数，也可以像下面这样用作对象的属性值。如果使用 `// @options:`，请把它和选项 JSON 一起写在首行。下面的例子会原样显示反引号和 `${hint}`，并保留末尾换行：

```text
const args = { message: <<'HDOC_TEXT'
`Image released.${hint}`
HDOC_TEXT
};
observe.text(args.message);
```

结束标签（这里是 `HDOC_TEXT`）必须顶格写。建议让它独占一行，不加尾随空格。也可以在标签后直接续写代码，例如 `HDOC_TEXT.trim()` 或 `HDOC_TEXT;`。同一块内，独占一行的结束标签优先。后一个块复用同名标签时，它的独立结束行不会覆盖前一个块的同行写法。若正文中也有类似 `HDOC_TEXT;` 或行末的 `<<'HDOC_TEXT'`，请换一个标签，以免正文被当作代码执行。如果下一条语句以 `(` 或 `[` 开头，请在它前面加 `;`，以免 JavaScript 把它当作上一条表达式的延续。

复用旧示例时，去掉 `// @heredoc` 和 `// @endheredoc`，把 `hdoc.message =` 改成 `const message =`，后续直接引用 `message`。原文块本身不会执行命令；把文本传给 `tools.run_command` 后，命令解释器仍会按自己的规则解析它。

同一会话的 cell 可以通过 `state` 共享数据和函数。例如，先写入 `state.n = 2` 和 `state.add = x => x + state.n`。在另一条 cell 中执行 `observe.text(state.add(3))`，会看到 `5`。嵌套对象和数组也能直接修改，例如先执行 `state.debug = { rows: [] }`，再执行 `state.debug.rows.push(1)`。

**停止 cell 不会撤销已完成的修改。** 出错、取消或超时后，可以先检查 `state.debug`，避免重复修改文件或调用外部服务。无论是工作区还是对话，同一会话中的其他 cell 都可以在当前 cell 等待工具时查看和修改状态，`await` 后请重新确认所需的值。进程异常退出后只能恢复最近保存的状态。

同名赋值会覆盖旧值，数据和函数之间也可以互相替换。数据和函数合计最多保留 256 项。写入时如果超出条目数或总大小限制，会自动移除最久未使用的条目，不区分数据和函数。用 `Object.keys(state)` 查看还保留着哪些条目。要删除示例中的条目，执行 `delete state.n` 和 `delete state.add`。

要让保存的函数自带原文，请把原文块写在函数内；函数外的变量不会一起保存。若保存时提示值过大，请缩短正文或在调用时传入。上下文压缩会保留已保存的状态，也不会撤销已完成的工具操作。

cell 支持顶层 `await` 和 `Promise.all`，但没有 Node.js 全局对象、模块导入或直接文件/网络 API。通过获准的 `tools.NAME(input)` 调用所需工具；每个工具仍执行自己的权限检查。用 `observe.result(result)` 或 `observe.text(value)` 选择要返回给模型的证据。查找文件原文时使用 `result.data.results[0].text`，不要把带行号的 `content` 当作原文。

要让模型看到图片、听到音频或查看本地视频采样，请将原始结果传给 `observe.result()`，例如 `observe.result(await tools.view_image({ path: 'chart.png' }))`。JavaScript 只收到媒体元数据，不接收媒体字节。要在一个 cell 中比较多个视频片段，对每个区间调用一次 `tools.view_video`，按希望模型查看的顺序逐个传入结果。若超限，请缩短区间或降低采样帧率。模型支持时，开启 Code Mode 后，`view_video` 和 `audio_read` 只列在 `run_code` 的工具目录中；关闭后可直接调用。原生 `video_read` 仅支持直接调用。

Code Mode 加工前能拿到的信息与直接调用相同。将工具结果或捕获的工具错误传给 `observe.result()` 可原样展示，也可以用 `observe.text(result.data.exitCode)` 只展示命令退出码。命令结果中，`incomplete` 表示输出有丢失，`fragment` 表示只显示片段。脚本无法从 `data` 找回省略的正文。文件分页时，从 `nextOffset` 继续读取。

`run_code`、`run_code_wait`、`question` 和仅限直接调用的工具不能在 cell 内调用。使用 `tools.tool_search` 查找延迟加载的工具；找到的工具从下一次模型请求起可用。每个 cell 的输入和文本输出各限 1 MiB，最多调用 128 次工具；同步 JavaScript 最多运行 120 秒，异步等待不占用该时限。取消、超时或输出超限可能发生在部分操作已完成之后；失败不会回滚已完成的更改。Code Mode 不会把有写入权限的工具变成只读，也不替代节点和操作系统的权限控制。

后台命令返回 `processId` 后，用 `run_command_wait` 获取输出。首次等待和后续轮询均默认 30 秒，最长 600 秒；低于 10000 毫秒（包括 0）的 `yieldMs` 按 10 秒处理。等待到期或被打断不会终止进程，也不会延长进程自身的超时。若状态仍为 `running`，用同一 ID 继续轮询，无需重新执行命令。

用 `action: "write"` 发送输入。`action: "cancel"` 会终止运行中的进程；若进程已经结束，该操作会清除缓存的结果。尽快领取需要保留的终态输出，较早结果可能被清理。

启动或查询 cell 时，`yieldMs` 默认 30000 毫秒。设为 0 可立即查看当前状态。非零等待至少按 10 秒计算，再为内部工具返回结果预留 1 秒，合计最长 600 秒。若调用 `cell.yield_control()`，当前等待会结束，但代码继续运行；使用返回的 `cellId` 调用 `run_code_wait` 查看进度或结果，传 `action: "cancel"` 才会取消 cell。结束一次执行不会自动取消已登记的 cell；会话资源回收、超时或节点关闭会终止它，重启会话后无法恢复代码。旧 cell 在原执行结束后不能再发起新的协作或审批请求。

始终完整复制工具返回的 ID：`cellId` 以 `c_` 开头，使用 `run_code_wait`；`processId` 以 `p_` 开头，使用 `run_command_wait`。ID 类型不匹配时会返回 `MAR_AGENT_RESOURCE_HANDLE_TYPE_MISMATCH`，不会自动改用另一工具。等待输出或看到命令卡不代表后台进程或 cell 已完成；取消等待也不等于取消进程。

## 本地 SDK 与 CLI

`@myagentroam/agent` 可作为 TypeScript SDK 直接嵌入，也提供唯一命令 `maragent`。CLI 使用当前用户 HOME 下的 MAR 自有模型目录，不读取 Server 模型配置，也不会自动发现 Claude、Codex 或 OpenCode 配置。模型可配置为静态 API Key 或 `CODEX_AUTH_FILE` 凭据来源；仅当用户为当前命令显式传入 `--codex-auth-file PATH` 时，CLI 才只读加载该 Codex ChatGPT OAuth 文件。文件路径和 Token 不会写入模型目录、会话、日志或事件，CLI 也不会刷新或回写该文件。使用 `maragent --help` 查看运行、恢复、会话和模型管理命令。

独立使用时先安装包，再用 `maragent models list` 检查当前账号的本地模型目录；模型登记与运行选项以 `maragent models --help` 和 `maragent --help` 为准。CLI 的命令和 Agent 工具以运行账号权限执行，先选用专用账号和可信工作目录，不要在生产目录试运行。

独立 CLI 默认自动生成新会话标题，可用全局选项 `--no-auto-title` 关闭，或用 `--auto-title` 显式开启；恢复已有会话不重新生成。标题请求可能产生额外用量。`--format stream-json` 的 `model.usage` 事件提供按请求的原生用量快照，区分 conversation、compact 和 title；同一 recordId 只取最新 revision，不与 `usage.updated` 重复相加，缺失用量仍为未知。收到 SIGTERM 时，CLI 取消当前执行和标题请求并释放自己的会话资源，以 143 退出；SIGINT 取消以 130 退出。

独立 CLI 默认加载 Subagent 扩展。新模型默认可用于对话，但不自动用于子会话；使用 `maragent models edit <id> --subagent-model` 显式启用，`--no-subagent-model` 关闭。子会话模型必须同时启用 conversation 和 subagent，用途可通过 `models list` 查看，也可在 `models add/edit` 中使用 `--conversation-model` 或 `--no-conversation-model` 设置。

独立 CLI 的模型工具 `agent_start` 使用 `content` 与可选 `effort`；`agent_wait` 仅使用 `agentIds`，单目标也传数组，并统一返回 `agents` 数组。正数 `waitMs` 按实际传入值等待，没有隐含下限；`0` 只读取快照、不消费未读。`agent_stop` 只接受目标 `agentId`，停止不会将尚未交付的报告标为已读。SDK 原生接口仍使用自身的 `prompt`、`reasoningEffort` 与等待参数；独立扩展的角色、模型发现及 append/replace 投递语义保持不变。

SDK 最小示例使用一个兼容 OpenAI Responses 的端点。先按供应商的真实模型能力调整 URL、模型 ID 和 token 限制；设置 `MODEL_API_KEY`、`MODEL_BASE_URL`、`MODEL_ID`、`AGENT_HOME` 与 `WORKSPACE` 后运行。`session.run` 会发起真实模型请求，也可能执行工具；仅在有权限的隔离环境使用，密钥不要写入源文件或提交。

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

该示例只展示终态；需要增量事件时遍历 `session.run(...)` 返回的 execution handle，并在结束时等待 `result()`。使用自定义运行环境时，必须实现其声明的能力并自行设定权限边界；`LocalAgentHost` 不替代操作系统隔离。

下一步：[Agent 不可用或模型缺失](runner-troubleshooting.md)。

图片生成与桌面工具由节点提供。独立 SDK/CLI 保留通用工具与自定义 Skill，但不默认提供这两类能力；使用其他运行环境时，需自行接入。
