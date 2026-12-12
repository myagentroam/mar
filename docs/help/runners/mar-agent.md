---
title: 配置和使用 MAR Agent
lastUpdated: 2026-12-12
---

# 配置和使用 MAR Agent

MAR Agent 是随 Node 内置的编码 Agent，不需要安装外部 Agent CLI。每个用户都可在“管理 → MAR Agent 模型”添加和管理自己的个人模型；组织模型由有权管理员维护和授权。同时满足模型使用权和所绑定凭据作用域的用户即可在新会话中选择 **MAR Agent**。

Server、Web 和 Node 的版本切换及旧 Node 升级限制见[升级 MyAgentRoam](../deployment/upgrade.md)。

## 配置模型

OpenAI Responses 与 Anthropic Messages 的 API Key 模型可以单独配置 **SOCKS5 代理**，格式为 `socks5://[username:password@]host:port`，用户名或密码中的特殊字符需要 URL 编码。编辑时会按需读取已保存的代理；不修改则保留，清空并保存后直连，复制模型会继承代理且可修改。代理从执行 Node 连接，`localhost` 指该 Node，不是浏览器或 Server；代理失败不会回退直连。Responses 的 HTTP/1.1、HTTP/2、WebSocket 和 Anthropic 请求均使用此设置，执行 Node 必须声明支持模型 SOCKS5，否则需先升级 Node。订阅模型始终沿用 OAuth 凭据的代理，不提供模型级覆盖。完整代理地址只在授权编辑表单中读取，不进入模型列表、日志或会话记录；请勿公开截图中的代理密码。辅助任务使用其实际选中模型的代理，Web Fetch 等工具不继承模型代理。

模型表单的 **上下文回收** 可选「关闭」或「自动」，默认关闭。关闭时不做常规回收，自动 Compact 和图片硬限额回收仍生效。自动模式下，模型自主成功记录 `thought` 后的下一次请求，以及上一轮正常完成后的下一轮首个请求，可以触发常规回收检查。升级后，原「带思考摘要的 GC」归并为「自动」，原「自动」和「关闭」设置保留。两种模式均要求运行 Node 支持按模型控制上下文回收。更改对后续执行生效。

无论 GC 如何设置，MAR Agent 都可按需通过 `thought` 记录值得后续复用的结论。工作台在思考区只显示一条使用你所用语言的简短标题，不显示详细笔记或工具调用。Compact 不要求先记录 Thought。

“使用资源 URL”需要系统设置总开关与模型开关同时开启：全局默认开启，模型默认关闭，修改对下一次执行生效。当前用于图片视觉输入：开启时通过固定的 24 小时签名 URL 提供图片，过期不续期，不参与图片水位 GC；关闭时近期附件和工具图片保留在有界内联窗口，跨轮次继续可见。开启自动回收时，内联图片与文本共用 GC checkpoint：检查时若历史图片编码载荷超过 7 MiB，可按最早顺序回收到不大于 5 MiB，保护最近两个成功模型轮次；文本 GC 时可顺带回收超过 5 MiB 的成熟图片。单次请求的内联图片编码载荷上限为 15 MiB。无论上下文回收设为关闭还是自动，超限时都会尝试越过保护期回收旧图，不丢弃本次新图；回收后仍超限时，请求不会发送。淘汰不删除附件或图片文件。图片附件仍保存为文件并提供路径；需要再次查看时，模型可用附件路径或当前会话的 `resourceId` 重新调用 `view_image`；释放提示会保留对应资源 ID。该工具每次返回图片尺寸，单张结果最多 3 MiB；较大图片可显式使用 `resize` 缩放或 `region` 查看局部，处理源文件最多 20 MiB。图片预算不包含文字和工具定义，不等于整个请求体大小。HTTP URL 与内联模式共用独立资源存储，关闭 URL 不关闭视觉能力。旧格式历史图片不再作为图像输入恢复，原文本与附件文件保留。图片策略要求 Node 支持资源输入能力。

每个模型都是独立连接。表单提供 **Codex**、**ChatGPT 套餐授权**、**X订阅 OAuth（实验性）**、**OpenAI Responses** 和 **Anthropic Messages** 五种连接类型。选择 Codex 后直接选择已有 Codex 凭据；模型 ID 始终手工填写或修改，不提供目录选项，也不要求该 ID 出现在所选凭据的实时模型目录中。切换凭据时已填写的模型 ID 会保留，展示名称仍可自定义。实时目录仅在“加载模型目录”批量导入时读取。Codex 使用固定服务地址，OpenAI Responses 与 Anthropic Messages 则分别填写 Base URL 和内联 API Key。新建模型的上下文 Token 默认 `256000`、最大输出 Token 默认 `32000`；切换连接类型保留模型 ID、Token 上限、能力、思考强度和用途等兼容字段。OpenAI Responses 与 Anthropic Messages 之间保留内联 API Key 和自定义 Base URL，仅默认地址随协议切换；临时切换到 OAuth 再返回也保留已填写的 Key 和自定义地址。OAuth 使用固定地址，不兼容的 OAuth 类型必须重新选择凭据。编辑已有模型时保留保存值，Key 不回显，留空保留已有 Key。目录导入优先使用上游明确提供的限制；缺失上下文 Token 时预填 `256000`，可在导入前修改，缺失最大输出 Token 时使用 `32000`（小窗口会收窄至严格小于窗口）。图片输入、会话标题命名、Code Mode、Hosted Web Search、Responses 续接、可选思考强度和默认思考强度都在模型表单中维护；所有 Responses 连接类型均提供传输选项。普通工作区会话和托管对话生成标题时，会按模型排序使用首个已启用“会话标题命名”的可用模型；没有模型开启时回退当前会话所选模型。默认思考强度始终必填；即使不向用户开放强度选择，MAR Agent 内部请求也会使用该默认值；Grok 未配置可选强度时，不向上游发送不受支持的 reasoning 参数。

在可管理模型的操作列选择 **复制**，会打开预填的新建表单，默认名称附加“副本”。可以修改配置、凭据和归属，选择 **保存** 后才创建新模型，取消不会写入。未替换的内联 Key 或兼容 OAuth 引用由 Server 安全复用，不向浏览器回显秘密。新模型使用独立配置 ID，追加到列表末尾，不继承共享授权和测试结果。复制仍须拥有源模型管理权，新模型的归属和凭据作用域在保存时重新校验。

Responses 模型（包括内联 API Key）可选择 WebSocket、HTTP/2 或 HTTP/1.1；X订阅支持 WebSocket 和 HTTP/1.1。选定传输失败时不会静默切换协议。HTTP 与 WebSocket 均可勾选服务端续接，切换传输保留勾选状态。只有开启续接的 HTTP 请求发送 `store:true`；未开启续接的 HTTP 和所有 WebSocket 请求均发送 `store:false`，不提供独立存储选项。开启 HTTP 续接时，首轮及引用失效后的完整回放也会请求上游保存响应，请考虑其数据留存政策。只在上游支持时启用续接。上游明确报告引用不存在或过期且尚未提交语义输出时，会在请求尝试预算内回退一次完整历史；鉴权、限流及无关错误不按引用过期处理。Adapter 重建或核心提示变化也会完整回放。HTTP 续接要求 Node 声明对应能力。Anthropic Messages 的多轮提示词缓存自动管理，无需该选项。

企业管理员在新增模型和 OAuth 目录导入时，可选择 **个人 / 组织** 归属。模型归属与凭据作用域独立：使用全企业凭据不会自动共享模型。需要共享时，先创建组织模型，再通过授权入口共享给用户、组织或全企业；个人模型没有授权入口。编辑已有模型只回显归属，不改变归属；已有个人模型需要共享时，应按组织归属重新创建或导入。模型列表直接展示完整的可管理集合，不分页；编辑、测试、刷新和删除后会重新展示当前完整结果。

MAR Agent 不设置单次运行的累计 token 预算或模型往返轮次上限，也不会因累计用量强制收尾。长任务可在 Context GC 或 Compact 后继续；上下文容量检查、取消与模型请求超时仍然有效。模型服务商的套餐、账户及请求限制不受影响。

工作区会话分段标题及其 [Info 详情](../workbench/conversation.md)展示最近可用的 Latency 和平均输出 TPS。Latency 在收到首个有效模型语义响应后立即更新。TPS 是端到端估算：用 Provider 返回的最终输出 Token 数除以从发起模型请求到收到结束的耗时，正耗时不足 1 秒按 1 秒计算。输出可能包含未显示的推理和工具调用参数，耗时也包含首响应等待、网络和模型请求内的托管工具执行，不包含请求外的客户端工具执行。这个值不是模型的纯生成速度。缺少最终用量或有效计时、或请求取消时，不发布本次 TPS，同一 Run 内保留上一次有效值。

所有用户可在“我的模型顺序”Tab 按个人习惯调整当前获授权模型在选择列表中的顺序；该操作不会影响其他用户、管理员设置的默认顺序，也不会改变会话标题生成或模板候选。未被个人调整的新模型继续按管理员默认顺序排在后方。系统管理员在“模型”Tab 管理全局默认顺序，列表展示名称、连接类型、模型 ID、可用性、使用范围和测试状态，不展示凭据与 Responses 传输；Codex 传输仍可在模型编辑表单中查看和修改。删除模型不要求先禁用，也不会因当前正在使用而被阻止；已经开始的单次模型网络请求可自然结束，后续再使用该模型会按模型不存在失败。模型能力列仅用于查看。点击“调整排序”后拖动行首手柄，使用“保存排序”一次保存完整顺序并退出排序模式；“取消”会恢复调整前的顺序。

保存后使用“测试”，选择一个在线且版本、动态凭据能力和当前传输均兼容的 Node 执行真实最小请求。测试不会创建 Workspace Session 或 Run。测试成功或失败后弹窗都会保留，展示结果、错误码、HTTP 状态、消息、Server 请求 ID；如果 Node 提供上游明细，还会展示上游请求 ID、Content-Type、`Retry-After` 和可选择复制的纯文本响应正文。正文有安全长度上限，截断时会显示提示，HTML 不会执行或渲染。再次测试或改选模型、Node 会清除旧结果。失败测试仍按原规则显示错误通知，但诊断明细保留在弹窗中。列表和测试结果不会回显 API Key 或 OAuth Token；编辑时内联 Key 或已有 Codex 凭据留空表示保留原值。模型配置仍只由系统管理员管理；Codex 凭据则按凭据作用域由对应用户或管理员管理。

Codex (legacy) 和 ChatGPT 模型均提供 **速度 → 默认 / Fast / Ultrafast**。配置按 Responses 标准 `service_tier` 参数保存，适用于 HTTP 与 WebSocket 请求。存量 Fast 设置保留为 Fast，其余存量模型及新导入模型使用默认。可用性及额度消耗或费用由上游模型和账户决定，不支持时不会静默降级。独立 CLI 保留 `--fast-mode`、`--no-fast-mode` 兼容选项。

## 会话长时间没有新回复怎么办？

如果会话仍在运行，先查看是否有工具正在执行或操作等待你确认。等待模型回复时，MAR Agent 会自动处理临时断线、服务过载和部分响应中断，不必重复发送同一条消息。每次模型请求连同重试最多尝试 5 次。

- **连续 3 分钟没有生成新内容**：取消当前请求。如果还有剩余次数，自动重试。
- **累计等待 5 分钟没有可见进展**：即使模型仍在内部推理，只要没有新的回复、推理摘要、工具调用等可见进展，MAR Agent 就会断开当前请求。若还有剩余次数，保留已完成的上下文，重新连接并重试一次，从头计算这 5 分钟。同一步骤再次触发此超时或尝试次数耗尽时停止。

普通重连和空白输出不会重新计算这 5 分钟。执行本地工具和等待你确认的时间不计入。只要持续有可见进展，请求就不会因为总耗时超过 5 分钟而停止。

使用 Responses 模型时，重试会重新发送当前完整上下文，不沿用旧的服务端续接状态。WebSocket 会建立新连接，但会话和本次运行不变。用尽尝试次数后，错误提示会显示尝试次数、重试次数和最终原因。工具返回结果后发起的下一次模型请求或你发起的新运行从第 1 次开始计数。

**如果会话已因 `MAR_AGENT_MODEL_TIMEOUT` 停止**，请先核实上一步操作是否已经完成，尤其是写入文件或提交外部任务后，再在原会话中要求 Agent 从未完成处继续。反复超时时，可向管理员提供会话 ID、出错时间和错误码。等待期间每满 1 分钟仍无可见进展，系统会记录一次不含正文的诊断信息。无需发送对话正文或密钥。

## 对话模型与辅助模型

模型表单默认勾选 **对话模型**。只有已启用且勾选此项的模型，才能出现在工作模式或托管对话的 Composer、Subagent 以及模板主模型候选中。取消勾选后，模型仍可用于专用 Compact、会话标题命名和输入预测；这些用途仍需分别配置并满足模型与凭据使用权。对话模型也可用于上述辅助用途，“启用”和“会话标题命名”开关保持独立。

MAR Agent 子会话的模型还必须勾选 **支持 Subagent**。子会话的模型选择只显示同时满足两种用途且当前可用的模型；没有符合条件的模型时，候选列表为空。主会话的模型选择不受此开关限制。

已有模型会保留对话用途，新建及目录导入也默认开启。修改不打断已开始的执行；后续发送、续作或显式选择不再具备对话用途的模型时会拒绝执行，请重新选择可用对话模型。历史记录不会删除。

## 输入预测模型

在 **管理 → MAR Agent 模型 → 高级 → Prompt Tab** 单独保存全局开关、模型和思考强度，不改变 Compact 配置。全局默认启用但不预选模型；用户仍须有模型及凭据使用权，可在 **设置 → 外观（Appearance）** 切换“输入预测”（无已保存偏好时默认开启，已保存关闭仍关闭；仅工作模式，选择立即保存到当前浏览器）。工作模式支持四种 Agent；预测通过 Node 调用 MAR Agent SDK 的独立模型接口，通过结果工具 Schema 接收预测数据，不创建 Agent 会话或执行工具。操作方式和数据范围见 [输入预测](../workbench/composer.md#输入预测-prompt-tab)。

## 专用 Compact 模型

系统管理员可在 **管理 → MAR Agent 模型 → 高级 → Compact** 配置启用开关、已有模型和思考强度。这是一份系统级配置，不在“系统配置”页面；企业默认优先选择根组织模型。默认关闭，关闭时继续使用当前会话模型整理上下文。保存只影响之后的运行，不切换当前正在执行的模型。

还需在当前执行模型的表单中勾选 **统一 Compact**，才会使用系统专用模型。此项默认关闭，新建、导入及未配置的存量模型均使用原模型 Compact；子会话按自身实际模型的开关判断，不继承父模型设置。专用摘要模型自身无需勾选。更改从后续执行生效；旧 Node 未声明支持该开关时保守使用原模型 Compact。

若升级后 Compact 面板提示已保存的配置无效，系统不会载入或迁移旧设置。有写入权限的系统管理员可以重新选择模型与思考强度并保存，也可保持专用模型关闭并保存。在此之前，会话继续使用当前模型整理上下文。

Node 扩展固定使用高密度 Textual Continuation IR 提示词，不提供独立 CLI 参数。IR 标题和字段名使用英文，自然语言描述可跟随任务语言。未启用或回退时使用 Core 普通结构化交接提示词。专用模型只生成内部交接摘要，不执行工具，也不改变会话主模型。普通会话和托管对话都需满足实际运行用户的模型使用权及凭据作用域；系统启用不会自动授予使用权。输入本地估算超出专用窗口时会在首次调用前裁到窗口的 90%，可能省略较早或冗长证据。专用模型不可用、仍超限或生成失败时，自动回退当前模型的默认整理；不对专用模型做二次容量裁剪或重试。取消或整理总时限耗尽不会触发回退。摘要仅供会话续作，不作为公开聊天正文展示。

MAR Agent 使用滚动摘要压缩远期历史，优先原样保留最近 8 个完整的模型执行轮次及其工具结果。准备水位由这些轮次新增的历史量决定，没有固定的原文保留上限。达到准备水位后在后台生成并保存摘要，不中断当前任务。距离输入窗口上限只剩 10% 或 30,000 tokens（取较小值）时，在下一次模型请求前安装摘要；尚在生成则等待。若没有有效候选，会先生成再安装；若当前容量不足以同时保留这些轮次并继续执行，则优先腾出工作空间。

手动 Compact 不等待水位。有可用摘要时直接安装，否则基于当前历史生成。通过 SDK 指定自定义侧重点（例如 `session.compact({ prompt: "保留实验结果" })`）时，会重新生成摘要。

后台准备摘要不会出现在时间线中。需要等待压缩时显示「正在压缩上下文」，成功安装后显示「上下文已压缩」，不公开摘要正文。成功整理后若仍有保留尾部，Context 用量在下一次前台请求报告用量前保持未知；没有保留尾部则重置为 `0 / window`。后台 Compact 用量仍计入成本，但不覆盖前台上下文用量、Latency 或平均输出 TPS。

## ChatGPT 套餐授权

“OAuth 凭据”Tab 在同一张表展示 **Codex (legacy)**、**ChatGPT 套餐授权** 和 **X订阅**。添加 ChatGPT 凭据时选择 **ChatGPT 套餐授权**，再选择浏览器当前电脑上的在线 Node；该 Node 必须支持本机登录。打开本机登录入口，在 OpenAI 页面完成授权。选择远程 Node 无法接收当前浏览器的 loopback 回调，请取消并重新选择。

本机 Node 只作为临时登录器；最终凭据由 Server 保存和统一刷新。其他远程 Node 不需要参与登录，只要获授权就可共用该凭据。个人、组织和全企业作用域及管理/模型使用权限与 Codex 凭据一致。重新登录也需本机 Node，使用已签发的 client ID；取消或失败不会覆盖现有凭据。

模型使用固定的公开 OpenAI Responses 地址，不使用旧 Codex backend。支持 HTTP/1.1、HTTP/2 和 WebSocket；HTTP 与 WebSocket 均可启用 `previous_response_id`，在用户与工具多轮间增量续接；WebSocket 额外要求同一健康连接，重连或 Adapter 重建后回放完整必要历史。不支持以此凭据调用图片生成。可选 SOCKS5 同时用于 Node 登录、Server 刷新与目录，以及运行 Node 的模型请求。

身份登录成功但缺少套餐使用权限时，凭据会保留并明确显示“未授权”，不能加载目录或用于模型；请重新登录并授予套餐使用权限。该状态不等于 Token 失效，也不会自动改用 API Key 计费。新凭据不提供旧 Codex 私有用量查询，账户标识来自已验证身份；目录没有提供的上下文窗口需在导入时补齐。Token 不会返回管理页面。

在 ChatGPT 凭据的**详情**中选择**管理用量**，会在新标签页打开 [ChatGPT 设置 → 用量](https://chatgpt.com/settings/usage)，查看套餐或本应用的限制并调整可用设置；请确认 ChatGPT 当前登录的是该凭据对应的账户。收到 `subscription_sharing_usage_limit_exceeded` 时，聊天错误消息会用纯文字提示用量限制，以及需要打开的 `https://chatgpt.com/settings/usage` 地址，不提供额外按钮或链接交互；普通 429 不会被当作套餐额度耗尽。

## X订阅 OAuth（实验性）

在“OAuth 凭据”中选择“添加 OAuth 凭据”，类型选择 **X订阅 OAuth（实验性）**，填写名称、归属和可选 SOCKS5 URL。打开显示的 xAI 授权页面并输入设备码；不需要选择本机 Node。请确认授权页面与要绑定的账户后再同意。共享公共 OAuth 客户端可能显示 Grok Build 名称；是否允许推理取决于上游账户和订阅资格，付款金额或登录成功都不保证模型访问权。

代理格式为 `socks5://[username:password@]host:port`，特殊字符需要 URL 编码。Server 的设备码、Token 换取、身份查询、刷新、目录、额度和撤销请求，以及执行 Node 的模型请求，均使用这份配置；代理不可达时不会回退直连。Server 和执行 Node 都必须能访问代理地址，远程 Node 上的 `127.0.0.1` 不是 Server 本机。打开 xAI 授权页使用浏览器自身网络，不继承此代理。创建后可在凭据编辑中修改或清除代理，详情中可原样检查完整 URL；请勿公开截图中的代理密码。

登录成功后可以加载模型目录导入，也可以新建 Grok 模型并选择已有凭据、填写模型 ID。模型推理固定使用 `https://cli-chat-proxy.grok.com/v1`，提供 WebSocket 和 HTTP/1.1 SSE 传输选项，新建与目录导入默认 HTTP/1.1 SSE，编辑时可切换传输；Responses 续接默认关闭，此时两种传输均发送完整历史；两种传输均可手动开启 `previous_response_id`，实际支持由上游及账户决定，开启不代表兼容性保证。订阅代理的传输与续接支持不作保证；引用不存在时会回退一次完整历史，其他失败保留错误诊断。不提供速度档位、HTTP/2 或图片生成。仍使用 X 订阅 OAuth 凭据，不要求开发者 API Key；目录、身份与额度查询继续使用订阅代理。升级 Server 时会自动将误配置为开发者 API 地址的订阅模型迁回订阅代理，保留其他配置并清除旧测试状态。Hosted Web Search 可在模型表单开关，新建和目录导入默认开启；已有模型保持原配置，需编辑勾选并保存才会开启。重新导入会创建独立模型，不修改已有模型。执行 Node 必须支持新的 Responses 参数能力，否则需要升级 Node。

在凭据详情中点击“查询用量”，可手动查询本周期已用/剩余百分比、周/月周期、重置和查询时间，以及单独列出的额外美元余额。缺失值显示“—”，不是 0 或无限；不推算剩余 Token，不展示不存在的 Token 统计。查询失败不代表推理不可用；用量不会自动轮询，关闭详情会清除结果。上游可能存在额外付费余额，MAR 不自动充值或更改计费设置，也不保证订阅调用永不产生额外费用。

Token 由 Server 保存并自动刷新，执行 Node 只取得短期访问凭据；失效时可重新登录。删除未被模型引用的凭据会尽力撤销上游 refresh token，撤销失败会明确提示。此接入依赖可能变化的订阅代理协议，不建议用于要求稳定 SLA 的生产任务。

## 配置 Codex 凭据与模型目录

所有用户都可从“管理 → MAR Agent 模型”进入“我的模型顺序”和自己有权管理的 OAuth 凭据视图；只有系统管理员会看到用于配置模型的“模型”Tab。选择“添加 OAuth 凭据”并选用“Codex (legacy)”时，普通成员只能创建个人凭据，组织管理员还可选择其管理组织子树内的组织凭据，系统管理员可选择组织或全企业凭据。个人凭据仅所有者可见，组织凭据仅系统管理员和覆盖该组织的组织管理员可见，全企业凭据仅系统管理员可见。填写名称、作用域及可选 SOCKS5 代理后开始设备登录；该代理仅用于 Codex OAuth 请求、模型目录请求，以及引用此凭据的 Codex 模型请求。系统显示设备码和验证页面，并按服务端间隔自动轮询；等待期间也可选择“刷新登录状态”立即查询一次。只有登录成功、Token 交换及账户校验完成后才保存凭据。取消、失败或过期的登录不会创建凭据。

凭据列表和详情分别展示当前 access token 的到期时间和 ChatGPT 上游给出的最早可刷新时间；未知的最早可刷新时间显示“—”，这两个时间都不表示 refresh token 到期。refresh token 仍有效且授权正常时，Server 会自动在临期换码；长时间运行任务的 Node 也会自动续取访问令牌和运行票据，不依赖下一次模型调用。暂时失败或返回的令牌仍临期时有界重试；持续断线或凭据失效仍需恢复连接或重新登录。手动刷新可以提前请求换码，是否成功以上游响应为准；自动续期仍遵守最早可刷新时间。真正换码成功后，列表和当前详情立即显示新的到期时间、最早可刷新时间与最近刷新时间。操作列提供“详情”“编辑”“测试”和“删除”。选择“编辑”可修改名称、作用域和 SOCKS5 代理。缩小凭据作用域时，如果已有模型授权超出新作用域，保存会被拒绝，需先收窄模型授权。详情会单独读取并原样显示当前凭据的完整 SOCKS5 URL，并提供刷新、重新登录、查询用量和加载模型目录。选择“查询用量”后，页面显示总 Token、上一日用量、连续 7 个自然日 Token 合计、当前限额窗口的已用百分比、重置时间、本次查询时间；上一日的具体日期与 UTC 偏移以小字显示在用量数值下方。即使昨日没有统计桶，也显示该日期，用量显示为“—”且不回退到更早日期；最新桶若为当地当天，仍不计入 7 天合计。统计日按 `America/Los_Angeles` 换日：夏令时为 `UTC-07:00`（UTC+8 的 15:00），冬令时为 `UTC-08:00`（UTC+8 的 16:00）。系统不会自动轮询，关闭详情后也不会保留完整代理串或用量结果。被模型引用的凭据必须先解除引用才能删除。页面不会展示自定义元数据、已导入模型数量、access token、refresh token、ID token、上游原始用量响应或 FedRAMP 标记。

选择“加载模型目录”会实时读取该凭据可见的 Codex 模型。页面逐项显示系统支持的思考强度（包括 `ultra`）、目录提供或系统归一化后的默认强度，以及真正未知的上游强度。勾选要导入的条目；只有上游未提供上下文窗口时才需要补齐，缺失最大输出不会生成输入项。目录不提供可用状态开关，导入后的模型默认启用并采用目录默认强度；传输方式和 Responses 续接等设置统一在模型视图中调整。Codex 和 ChatGPT 每次从目录导入都会创建新的独立模型，即使凭据、上游模型 ID、展示名称和归属完全相同。已有模型和授权保持不变；新模型使用导入默认配置，不继承已有模型的设置或授权。目录发生变化时页面会要求重新确认。

## 配置使用授权

新建模型默认为“受限”，升级前已有模型会迁移为“公共”。模型列表的“使用范围”列显示当前状态：

- 向“整个企业”授权后，模型成为公共模型。
- 未向整个企业授权时，可分别授权给用户或组织，模型保持受限。
- 系统管理员始终可以管理全部模型，不受模型授权记录限制；实际使用仍必须位于模型所绑定凭据的作用域内。

点击模型行的“授权”可查看、添加或撤销授权。模型授权范围必须完全包含在所绑定凭据的作用域内，例如组织凭据不能授权给该组织子树以外的用户、组织或整个企业。普通用户的新会话模型目录只显示同时满足“已启用”“当前用户有模型授权”和“当前用户位于凭据作用域”的脱敏模型；主 Agent 和 subagent 使用同一份授权模型集合。

禁用模型后，后续新会话、消息和会话命令会被拒绝。撤销用户权限、用户离开凭据组织作用域、模型改绑或解绑凭据、凭据失效后，运行时也会在每次解析动态凭据时重新拒绝后续请求；Node 已经接收且不再需要解析凭据的工作不会被强制中止。再次打开已有 MAR Agent 对话时，如果原模型已不在当前可用目录且目录仍有模型，Web 会自动保存目录中的第一个模型，并把思考强度切换为该模型的默认值；目录为空时不会切换到其他 Agent。模型可直接删除，无需先禁用或等待活动任务结束；已经取得配置的执行可继续，后续解析该模型将按不存在失败。

## 会话与权限

对于超出快速查询的工具任务，MAR Agent 的提示词会引导它在开始前简要说明从哪里入手，长任务中按需汇报阶段进展、关键发现、方向变化或阻塞。进度消息显示在对话中，不逐条播报命令，也没有固定频率。需要调整当前任务时，参见[对话输入与运行中补充指令](../workbench/composer.md)。

Node 提供 **Auto** 和 **完全访问（Full access）**。新建普通工作会话默认 Auto；已有会话保留保存的档位，进入 Goal 不会把 MAR Auto 自动升级为完全访问。独立 SDK/CLI 仍默认 Full access，托管对话保持原有隔离与权限策略。

Auto 由当前模型判断。普通工程操作直接继续；用户已经明确授权目标、范围和重要影响的操作也直接继续，不因操作敏感而重复确认。只有实质性的授权问题仍未解决才 ask；deny 仅用于仍然有效的禁止或无法合理控制影响的极端危险。换工具、重试、分轮或委派不改变已有授权；范围或影响实质改变、用户撤回授权时才重新判断。

会话内的 `thought`、`todo`、`sleep`、`skill_load` 和 `tool_search` 不向模型展示 Auto 的 `permission` 字段。搜索发现的 MCP 工具仍按普通工具处理。

Code Mode 由模型优先在外层 `code_exec` 整体声明 ask/deny。内部 deny 只拒绝该次工具调用，在结果 `data` 中返回 `error: MAR_AGENT_PERMISSION_DENIED` 和简短 `message`，不抛出 JS 异常或结束整段代码；后续依赖步骤应先检查返回结果。该工具仍记录为失败，其他异常保持原有处理方式。

ask 通过 工具审批卡在线等待，显示公开原因、命令/参数/代码、工作目录与到期时间。点击允许后执行已捕获的原调用；多个请求分别审批。10 分钟未决定即过期，不执行，也不视为用户拒绝。拒绝、过期和模型 deny 仅使该次调用失败，模型可在剩余授权内继续或自然停止；不能自动重试或绕过用户拒绝。取消后、已决定或过期的卡片不可执行。Goal 与自动化沿用 Node 现有策略。无在线通道的独立 SDK/CLI 在 ask 时停止；之后的新指令不会重放旧调用。

使用 [Steer 补充消息](../workbench/composer.md)时，已接收的消息会撤回仍在等待确认的前台调用。原卡片标记为「已撤回」，旧调用不执行；当前这轮会在工具批次结算后继续处理新消息。普通排队消息不撤回审批，已经作出的允许或拒绝也不受影响。

**Auto 不是操作系统沙箱，也不是独立安全审查器。** Full access 不做 Auto 自评，两种档位都保留 Host 路径与资源校验，工具使用 Node 服务账号的实际权限。请使用低权限专用账号并限制 Workspace 和主机权限。

原生会话记录保存在 Node 运行账号的 `~/.mar/agent/sessions/`。Server 不保存会话正文。MAR Agent 支持 Plan、Compact、question、MCP、图片和 subagent。模型可通过 `todo` 工具的 `action: read | write` 读取或整体替换当前会话的任务清单；空列表可清空清单。Todo 更新会显示为任务清单，已有会话的清单与历史保持兼容。每个 subagent 都是独立持久化的子会话，保留自己的历史和父子关系，但默认会话列表只显示用户根会话；Agent Network 支持根会话、子会话和孙会话三层，不支持第四层。目标模式由 Node 的统一 Goal 流程管理，不在 Agent SDK 内重复实现。

MAR Agent 会扫描 HOME 与工作区中的标准 Skill 目录，先向模型提供名称和用途摘要。Agent 按需调用 `skill_load`，用户无需在请求中写出技能名称。技能指导会加入模型上下文，不作为工具输出。上下文 GC 保留每个已加载技能的最新版本。Compact 清除摘要快照覆盖的指导，保留快照之后加载且仍适用的指导；Agent 可按需重载。同名技能按 Workspace、用户、SDK 内置的顺序选择；项目指导不能改变工具参数或主机权限。

### 命令执行环境

`exec` 默认启用登录配置。Bash 按原生顺序读取首个可读的 `~/.bash_profile`、`~/.bash_login` 或 `~/.profile`，并在 `BASH_ENV` 未设置或为空时补加载可读的 `~/.bashrc`；PowerShell 默认加载启动配置。配置属于执行命令的 Node 服务账号，不是浏览器用户。每次命令启动都会重新读取配置；托管对话只读取隔离环境中可见的文件，不加载宿主账号的配置。

需要跳过登录初始化时，可以让 Agent 使用 `exec({ command: "…", login: false })`。登录 Shell 仍是非交互模式：如果工具链 PATH 位于 `.bashrc` 的非交互 `return` 后面，应将这类通用环境配置放到登录配置中，或移到该提前返回之前。MAR 不会绕过这个保护，也不会把一次命令中的 `export` 写回 Node 或后续独立命令。

### 子 Agent 高级控制

Node Agent Network 不设置旧的 16 个创建或并发限制；独立 SDK Subagent 扩展保留自己的准入策略。

协作工具为 `agent_start`、`agent_send`、`agent_wait`、`agent_stop`、`agent_list` 和 `agent_view`。`agent_start` 接受文本任务和非空标题，启动后立即返回 `agentId`，不等待任务完成。默认创建直接子会话；`relation: "peer"` 创建独立的横向会话，不自动向发起方回报，可按返回的 Agent ID 显式等待或发消息。横向会话可使用获授权、已启用的对话模型；子会话还要求模型支持 Subagent。对应 CLI 用法见 [marctl](../operations/marctl.md)。

`agent_send` 可发送文本消息、更新 Goal 或对获授权会话的审批作决定；可指定投递意图，包括替换当前执行。`agent_wait` 默认等待直接子会话终态 30 秒，`waitMs=0` 只查看快照，正数按传入时长等待。`agent_stop` 只需会话 ID，停止目标当前执行并清除 Goal；列表和查看工具用于发现获授权的会话及其状态。

`agent_view` 仅接受 `agentId`，返回状态、当前 Goal 和有界最近活动，不公开 Run 或 Execution ID，不读取会话历史。完整记录通过独立的 `marctl agents history <session-id>` 按需分页查询；`marctl agents view` 遵循相同的状态查询边界。

目标空闲且没有当前或保留执行时，`agent_wait` 返回 `AGENT_IDLE`，摘要明确说明“Agent is idle; there is no execution to wait for.”，不表示会话不存在或任务失败。空闲会话若仍保有真实终态执行，则正常返回该执行结果。省略目标且没有子会话时返回 `AGENT_WAIT_NO_TARGETS`；显式目标不存在时返回 `SESSION_NOT_FOUND`。等待不会启动空闲会话。

同一获授权 Node/Workspace 内，消息、显式等待、Goal、停止、审批及 marctl 会话设置均不按父子关系限制；目标 Run/队列用户归属、模型及资源授权仍有效。发送不建立横向自动订阅。

子 Agent 的未读公开消息与新终态会在父 Agent 下一次正常模型请求前自动送达，包括原生 Extension API 创建的直接子 Agent；父 Agent 无需反复使用 message wait 检查进展。自动送达不唤醒空闲父 Agent，也不延迟正常最终回复；交付所必需的结果仍应在结束前主动汇合，真正阻塞时仍可使用 `agent_wait`。自动送达与模型的显式等待共享已读位置，因此已经送达的正文或终态证据不会在后续等待中重复返回。子 Agent 的内容是待核验的上下文，不是新的用户指令或授权。

Node 为每个父子观察关系保留最近 10 条未读更新，跨执行统一计数；超限移除最旧记录，并通过 `omittedUpdates` 报告自上次确认以来的遗漏数量。该计数属于父子观察关系，不表示某一次执行丢失了相同数量的消息。提示随观察结果确认后清除，完整公开历史仍可按需读取；窗口不保证无限保留全部未读内容。

Node 原生 `agent_send` 使用 `delivery` 参数，取值为 `STEER` 或 `QUEUE`。携带正文时默认使用 `STEER`；其他 Agent 的 `marctl agents send <id> -m <text>` 也是如此。纯 Goal 更新或审批操作不涉及消息投递。及时沟通建议使用 STEER；QUEUE 更适合用户或接收方明确要求延后的输入。输入要等当前工作和前面的队列项结束后才消费，有活动 Goal 时，必须等到该 Goal 退出才消费。已接收不保证立即处理。

消息被接受后，通常无需另外回复或索取收悉确认，也不必仅为确认收到而立即查看会话。主、子 Agent 建议并行推进有意义且不重叠的工作；没有其他本地工作可做，且需要结果解除阻塞或收尾时，再考虑等待。必要的任务结果、澄清、阻塞、冲突和决策信息仍应正常交付。

原生 `agent_list` 只接受 `scope`、可选标题片段 `query` 和 `limit`。省略 `scope` 或选择 `tree` 时，返回当前会话所在的协作树，包括已登记且获授权的根、祖先、同级及后代；空闲及已结束执行的会话也保留。选择 `active` 时，返回当前 Workspace 内正在运行或睡眠的会话，不把最近聊过、Goal 已启用或队列非空当作活跃。已知会话应直接复用其 ID，不按标题自动选址或派发。

`query` 在选定范围内按标题片段过滤，忽略首尾空白及大小写，并统一全角等兼容字符；`limit` 默认 10、上限 100。结果为 `scope`、`currentAgentId`、扁平 `sessions` 和 `truncated`，每项只含 `id`、`parentSessionId`、`title` 和 `status`（`RUNNING`、`SLEEPING` 或 `IDLE`）。两种范围均按活跃优先、最近活动时间倒序排列，通过 parentSessionId 保留树关系；父项可能因过滤或授权不在结果中。无匹配返回空列表，超过 limit 时标记截断，不提供 cursor 或翻页；可用 query 缩小范围。列表不扫描 Agent 的原生会话历史、不恢复执行、不自动订阅。`marctl agents list` 使用相同参数和返回字段；独立终端没有当前会话时默认 active，currentAgentId 为 null，显式 tree 会报缺少会话上下文。

```js
await tools.agent_list({});
await tools.agent_list({ scope: 'active', query: 'review', limit: 20 });
```

`sleep({ durationMs })` 提供有界定时等待，时长必须为 1 至 1800000 的整数毫秒（最长 30 分钟）。已接受的用户补充或子 Agent 未读公开消息会提前唤醒；消息随后沿正常路径自动注入并标记已读，不会重复唤醒。它不会监测外部条件，也不会因进程或 cell 完成而唤醒；已有资源应使用对应的 wait。`sleep` 始终由模型直接调用，不可在 Code Mode cell 内调用。

`agent_wait` 使用 `agentIds` 数组指定获授权的目标，包括单个目标：

```js
agent_wait({
  agentIds: ['a', 'b', 'c'], // Replace with IDs returned by agent_start.
  mode: 'all',
  waitFor: 'completion',
  waitMs: 300000
});
```

`agentIds` 必须包含 1 至 8 个不同 ID，单目标使用 `agentIds: ['id']`，不再接受 `agentId`。`mode: 'any'`（默认）等待任意一个满足条件，`mode: 'all'` 等待全部；`waitFor: 'completion'`（默认）等待终态，`waitFor: 'message'` 等待每个目标的最新未读公开消息或终态，普通工具活动不会唤醒。失败、取消和中断也属于终态，不代表任务成功。显式集合共用一次超时，返回按输入顺序排列的 `agents`、集合 `waitOutcome` 和尚未满足条件的 `pendingAgentIds`；超时可以返回部分结果。`waitMs=0` 只返回状态快照，不读取或消费未读消息。超时或取消等待不会停止子任务。省略目标仍只从直接子会话中选择，返回的目标也放在 `agents` 数组中；marctl 的单目标命令不变。

原生协作工具的直接返回与 Code Mode `data` 使用相同的精简结果：保留目标身份、实际操作状态、等待取得的新消息或终态结论，以及部分失败、未知结果和错误码，不提供内部审计回执、队列项 ID 或内部执行关联 ID。`agent_start`、`agent_send` 的 `goal` 是跨执行持续推进的目标，区别于本次消息；省略或 `null` 保持现状，`objective` 设置或替换目标，`clear` 清除目标但不停止当前执行。

### 协作白板

每个 Agent 始终保留自己的协作白板，并可显式关注一块额外白板。启动 Agent、设定 Goal 或发送消息不会建立新的关注，也不会切换已有关注。

`boardAgentId` 就是板主的 Agent ID。`read` 可按该 ID 读取同一工作区的协作白板，即使板主空闲也能查看；省略 ID 则读取自有板。读取返回内容和最近最多十条变更摘要，不改变关注或写权限。`join` 用活动协作白板的 `boardAgentId` 建立或替换额外关注。用 `whiteboard({ action: 'leave' })` 取消关注，不删除内容，也不影响自有板。`update` 可指定自有板或有效关注的白板。

自有板和有效关注的板都会自动提供。编辑可唤醒休眠中的订阅者，不会启动空闲会话。板主本轮工作结束后，其他 Agent 会暂停收到该板的更新，但仍可按 ID 读取。订阅方仍在原轮工作时，可重新加入活动的白板；同板成员的新消息送达时，也可恢复原关注。订阅方开始新一轮工作时不继承旧关注。

### Web 搜索与抓取

开启 Hosted Web Search 时，Auto 与 Full access 均使用所选模型服务的原生托管搜索，不需要客户端 permission 声明，也不同时提供自托管搜索；关闭时使用 Server Compose 内置 SearXNG。Web Fetch 由 Node 本地直连执行，不读取模型凭据，也不会继承 Codex 凭据配置的 SOCKS5 代理；它可访问 Node 网络可达的任意 HTTP/HTTPS IP 或域名（包括内网），并默认接受自签名或其他不受信任的 HTTPS 证书。如需严格校验证书，在 Node 服务环境设置 `MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS=0`。

Web 工具由 Node 宿主按本次执行注入，不是 Agent SDK 的内置网络能力。`web_search` 返回有界的搜索片段；`web_fetch` 通过 Chromium 打开 URL，或使用页面引用继续阅读、按字面文本查找。HTML 转换为有界 Markdown 阅读窗口，引用和续读游标显示在工具结果中；引用仅在当前会话可用，失效后需重新打开 URL。网页内容是不可信的外部数据。每个 Node 最多同时抓取 4 个页面；容量满时按先来先服务排队，不立即报繁忙。排队、浏览器轮换和抓取共享 30 秒总超时，超时后才返回超时错误；取消会移除对应等待请求。HTTP 错误、网络失败、超时或不可读页面只在该次请求结果中报告，不因一个网址失败取消其他独立请求；参数、权限、执行取消和运行环境异常仍按调用错误处理。共享 Chromium 空闲 30 分钟后关闭，运行满一小时后等待现有抓取结束并关闭；轮换期间的新请求也排队，之后按需重新启动。子 Agent 的搜索目录按其实际选择的模型投影，不沿用父模型的选择。浏览器不共享用户登录态或 Cookie，不提供点击、登录、任意脚本和下载接口，也不自动回退到其他抓取后端。托管对话的 `NONE` 网络策略不提供两种 Web 工具；允许联网的托管对话始终严格校验 HTTPS 证书。

Node 安装/升级时自动准备 Chromium，启动和抓取时不下载。浏览器不可用时检查服务账号的缓存与 Linux 系统库，详见[安装与注册 Node](../deployment/node-installation.md#web-fetch-浏览器准备)。

## 连接器配置与图片生成

**管理 → MAR Agent 模型 → 连接器管理** 只列出你有权管理的已有实例。选择 **新建**，选择内置连接器类型和归属，填写配置后点击 **创建**。每个个人或组织对 ImageGen 和语音工具（Speech Tools）各最多创建一个实例。组织实例由有权管理员管理，并通过连接器授权授予使用权。脚本连接器获授权后，凭据句柄并非安全沙箱：同一执行中的其他命令也可能读取该脚本可用的原始 API Key 或代理凭据。请使用专用、限额并可轮换的凭据。连接器配置与 MAR Agent 文本模型、OAuth 凭据目录、Compact、Skill 安装及 MCP 配置相互独立。

**语音工具**仅用于普通工作区运行。分别填写语音识别和合成的 OpenAI API Key，选择默认音色（初始为 `alloy`），可选填共用的 SOCKS5 代理。两条命令一起授权、启停。识别会上传所选音频，合成会发送所选文本。

可以问 Agent：「默认用什么音色？还支持哪些？」查询列表不会生成音频。说「这次用 `marin` 朗读这段文字」只影响本次合成，下次未指定时仍用默认音色。若音色不可用，请从列表中另选。

只需剪辑、转码或调整响度时，音频处理 Skill 在节点本地使用 `ffmpeg` 和 `ffprobe`，不上传文件。缺少这两个程序时请联系节点管理员，不影响识别与合成。升级后请新建此实例，重新核对授权和目标开关；原有独立实例不会自动合并。

编辑时，已保存的 API Key 不会回显，留空即可保留。只有能管理该实例的用户才能在编辑表单中查看已保存的 SOCKS5 代理。代理默认隐藏，点击眼睛图标会显示完整地址，包括其中的用户名和密码。清空可选代理并保存后将改为直连。列表和详情不显示密钥或代理地址。

关闭“启用”会停用所有节点和工作区上的该实例。只关闭“默认启用”时，仍可在指定节点或工作区单独开启。默认启用不代替授权。

新建时切换归属会清空已输入的密钥、代理和凭据选择。**ImageGen** 使用 OpenAI API Key 或 Codex OAuth。API Key 可配置 SOCKS5 代理；Codex OAuth 选择已登记的 Codex 凭据。切换认证类型会丢弃不适用分支的草稿。若原配置已不受支持，请重新选择认证方式并提供相应凭据。

在节点或工作区详情的 **启用设置** 中选择 **默认**、**开启** 或 **关闭**。选择 **默认** 时，工作区跟随节点，节点使用实例的默认值。这些设置不改变实例参数或授权。共享目标不列出个人实例，但你的个人图片生成默认配置仍可覆盖同层的组织配置。若 **最终状态** 为 **已被覆盖** 或 **待确认新版本**，该实例不会生效。实例已停用、未授权或节点不兼容、尚未同步时也无法使用。

运行准备按用户授权、目标范围和覆盖解析每个连接器；同一连接器先比较开启层级（工作区 > 节点 > 默认），同层按个人 > 下级组织 > 上级组织选择。如果还剩多个没有上下级关系的组织，系统选用组织 ID 最小的实例，其他开启的实例显示为“已被覆盖”。自定义连接器按清单 ID 比较，不会覆盖内置连接器。目标连接器不可用或工具调用失败时，不会改用另一个归属、Provider 或 API；其他可用连接器和文本任务仍可继续。ImageGen 的 `cr-imagegen-imagegen` Skill 提供使用指引，Agent 只在用户请求或明确授权时生成或编辑图片。

每次生成或编辑只输出一张静态 PNG，不支持生成或编辑 GIF；已保存的 GIF 仍可查看。OpenAI 可请求透明背景，实际支持取决于模型。

<a id="自定义-zip-与用户-api-key"></a>
<a id="custom-connector-development"></a>

### 自定义连接器开发与发布

Agent 自动看到连接器和 Skill 摘要。以 `office` 包的 `skills/pdf/SKILL.md` 为例，安装后可以直接用 `skill_load({name:"cr-office-pdf"})` 加载，无需先查看连接器详情。如果出现异常，可用 `connector_load({name:"office"})` 查看连接器详情（根 `SKILL.md`）来排障。配套资源相对 `baseDirectory` 定位，命令默认仍从 Workspace 执行。无配置、无凭据绑定的自定义包可声明 `["RUN", "HOSTED"]`，供[对话模板](../administration/conversation-templates.md)关联。

包根 `scripts/` 仅放连接器环境的安装、检查和诊断脚本。业务脚本放在所属的 `skills/<name>/scripts/` 下。注册命令时，在 `connector.json` 的 `scripts[].file` 中填写相对包根的完整路径。未注册的脚本只是配套资源，打包不会自动执行脚本。

Windows 下，连接器命令可使用 `#!/usr/bin/env node`、`#!/usr/bin/env python3` 等常见写法。无首行解释器声明的 `.py` 优先查找 `python`，指定 `python3` 时优先查找 `python3`。只有找不到首选程序或它无法运行 Python 3 时，才查找另一名称。MAR 不会自动安装 Python，也不会在脚本失败后换解释器重跑。Shell 脚本需要对应的 `sh` 或 `bash`。

新连接器的根 `SKILL.md` 应简明、可独立使用。说明功能和入口；无额外依赖时明示即可。有依赖时按功能列出必需和可选的软件、资源、解释器版本、Python 和 npm 包，给出在执行 Node 上安装和验证的简短示例。排障时只报告已确认的缺失项及受影响的操作。旧包没有此文件仍可使用。

同步连接器不会安装依赖。普通工作区中，只有你明确要求安装时，Agent 才可在已有权限内安装。托管对话不提供安装服务，缺少依赖请联系 Node 管理员。

**Node 管理员**只需在执行 Node 上准备一次依赖。个人工作区共用 `$HOME/.mar/packages`。独立软件放入 `apps`，在 `bin` 提供相对链接或启动脚本；Python 模块使用 `python/<主.次>`，CommonJS 包使用 `npm/node_modules`。MAR Agent 在已有搜索路径末尾追加目录，不改登录配置。`PATH` 依次追加 `bin`、`python/<主.次>/bin` 和 `npm/node_modules/.bin`；`PYTHONPATH`、`NODE_PATH` 和 `XDG_DATA_DIRS` 分别追加匹配版本的 Python 目录、CommonJS 目录和 `share`。可用 `echo "$MAR_PACKAGES_HOME"` 查看本轮根目录。原生 ESM 导入不查找 `NODE_PATH`。LibreOffice、Pandoc 和字体等优先使用系统软件包。

共享 Python 依赖是办公等任务的默认环境，按 Node 服务的 Python 版本选取，可能与项目不同。项目可自行使用 venv、uv 或 Conda。激活虚拟环境不一定会清除 `PYTHONPATH`；需要隔离时可在项目命令中覆盖或移除它，例如在 POSIX Shell 中运行 `env -u PYTHONPATH .venv/bin/python main.py`，或在 PowerShell 中运行 `Remove-Item Env:PYTHONPATH -ErrorAction SilentlyContinue; .\.venv\Scripts\python.exe main.py`。

Linux 上如需同时供普通工作区和托管对话使用，由管理员在 `/opt/mar/releases/<版本>` 发布已审核、归 root 所有的依赖，确保整棵目录和父目录不允许组或其他用户写入。将 `/opt/mar/packages` 指向该版本，旧版本保留到活动执行结束。不得包含凭据或用户文件。此环境优先于个人目录。只有具备已授权模板连接器的执行才会获得只读的 `/runtime/packages`，沙箱不会继承宿主账号的 Home 目录。

在 **连接器管理 → 新建** 选择 **自定义连接器** 和归属，选择 ZIP 安装包并点击 **创建**。安装后自动打开配置；如果版本已变更，请先核对版本再手动编辑。取消配置仍保留停用的待配置实例，可稍后编辑。

新安装的实例未启用，**默认启用** 也处于关闭状态。启用前请核对来源和脚本，脚本能访问工作区和本次执行可用的凭据。在 **编辑** 中打开 **启用**，然后选择：

- 要让有权使用此连接器的目标自动继承，打开 **默认启用**。个人包仅适用于自己的个人节点和工作区。
- 要限定使用范围，保持 **默认启用** 关闭，在指定节点或工作区详情中选择 **开启**。

保存后在目标详情中核对 **最终状态** 和 **节点同步**。工作区设置优先于节点设置，明确选择 **关闭** 可覆盖默认启用。

要替换安装包，请在列表中核对连接器和版本，点击该行的 **更新版本**，选择新的 ZIP 文件。点击 **更新版本** 确认后即发布，归属不变。若未收到结果，请刷新列表核对版本后再决定是否重试。已有凭据、默认启用或有目标单独开启时，管理者须登录网页，在 **编辑** 中核对并确认信任新版本，保存后才会分发。

通过网页安装不需要用户 API Key。如需从外部调用 MAR API，可在 **设置 → API Key 管理** 创建一把 Key，按需勾选唯一的「连接器管理」权限（查看、上传、更新发布、修改配置和删除），设置有效期或长期使用。创建和轮换时仅显示一次，请保存到秘密管理器；轮换立即替换旧值，泄露时撤销。每把 Key 可操作本人当前有权管理的多个包，不能管理其他 Key、读取运行密钥或代替 Node 注册令牌。

让 Agent 使用 HTTPS Server 地址 `MAR_SERVER` 和安全注入的 `MAR_USER_KEY`，不要把 Key 写入包、提示词或日志。将下列内容保存为 `connector.json`，在同一空目录打包：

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

默认个人；组织上传在 POST 地址后加 `?organizationId=17`（替换为实际 ID）。更新时递增三段数字版本、重新打包，用 `curl --fail -X PUT -H "Authorization: Bearer $MAR_USER_KEY" -H 'Content-Type: application/zip' --data-binary @hello.zip "$base/$instanceId"`，`instanceId` 来自上传回执或列表。上传即发布。更新只替换包，保留配置、密钥、授权和目标设置，不兼容的配置格式会被拒绝。用户 API Key 不能确认信任。

使用同一 Key 请求 `GET /api/connectors/instances` 获取修订号，`PATCH /api/connectors/instances/:id` 可提交 `{"expectedRevision":1,"expectedVersion":"1.0.0","configVersion":1,"config":{},"enabled":true}`（替换为当前值）。示例只启用实例。要同时默认启用，在请求中加入 `"defaultEnabled":true`；省略此字段会保留原设置。省略已有凭据字段表示保留。使用用户 API Key 不能读回凭据或代理。`DELETE /api/connectors/instances/:id` 提交 `{"expectedRevision":1}` 删除该实例及其自定义包、授权和覆盖。

ZIP 和解压后文件总量各不超过 10 MiB，最多 1024 个文件。清单放在根目录，可保留 README、LICENSE、参考文档和脚本等配套资源。命令与技能不要求固定前缀，只有清单声明的脚本会注册为命令。禁止宿主入口、Tool、Codex 或打包秘密。可声明 `credentials` 与扁平 `configSchema`，静态密钥字段须只写，脚本列出所需名称。代理字段使用 `format: "socks5-url"`、`writeOnly: true` 和 `SOCKS5_URL` 绑定，不设默认值。凭据别名不能与其他只写字段重名。

示例中的 `hello-greet` 只输出问候语，不需要也不会获得句柄。如果为它添加运行配置或绑定脚本所需的凭据，节点才会按命令名提供 `NODE_CONNECTOR_HELLO_GREET_HANDLE`。同一次执行中的其他命令也可能读到凭据原文，请只启用可信代码。脚本可用该句柄作 Bearer 令牌，向 `NODE_CONNECTOR_ENDPOINT` 下的 `/config` 和 `/credentials/<name>` 发送 GET 请求。

## Code Mode 工具编排

JSON 工具调用中，`code_exec` 使用 `code` 传入 JavaScript 源码，例如 `{"code":"observe.text(1);"}`；`apply_patch` 使用 `input` 传入完整 Patch 文本，`tools.apply_patch({ input: patchText })` 也采用同一字段，新调用不再接受 `patch` 字段。工具以 freeform 形式提供时，直接发送正文，不添加 JSON 包装。字段缺失或类型错误会指出缺失字段或预期与实际类型，不回显参数值。历史回放保留已完成工具调用的原始参数，不会再次执行这些调用。

六个 Agent 协作工具均支持直接调用和 Code Mode 内的 programmatic 调用。启用 Code Mode Only 后，它们通过 cell 使用，不额外保留双入口展示；子 Agent 自身按所选模型的配置使用 Code Mode。

Code Mode 默认关闭。只有在模型配置中开启 **Code Mode** 且 Host 提供执行能力时，MAR Agent 才向模型提供受限 JavaScript 编排入口；主 Agent 和选择其他模型的 Subagent 分别使用各自模型的开关。协议类型不会自动决定支持情况。模型可在一段代码中组合多个允许的工具调用并只返回需要的结果，以减少中间模型往返。 开启后默认采用 **Code Mode Only**：支持编排的工具（包括单工具操作）默认经 `code_exec` 调用，direct-only 工具及明确支持双边展示的工具保留直接入口；关闭时恢复普通直接调用。Only 控制模型可见入口和调用引导，不新增权限限制；运行时仍按工具调用权限、发现状态和 Host 策略处理。修改配置从下一次执行生效，不改变正在运行的执行。

开启 Code Mode 时，模型可直接调用 `exec` 或在 cell 内调用 `tools.exec` 启动命令；可按 `processId` 直接调用 `exec_wait` 或在 cell 内调用 `tools.exec_wait` 等待同一进程。同一进程上实际开始的新 `poll` 接管旧 `poll` 的实时输出。旧调用正常返回 `waitOutcome: interrupted`、`reason: superseded`，不读取输出增量，也不终止进程或 cell。`code_exec_wait` 仍按 `cellId` 等待或取消 cell 本身。`apply_patch` 也保留双入口。

成功的 cell 可用 `state` 在同一会话的后续 cell 和执行间传递小型 JSON 数据。成功 Compact 后从空状态开始；此前启动的 cell 不能把旧状态写回来。这不清空 Todo 清单，也不会撤销已完成的工具操作。

每个 cell 使用全新的 QuickJS WASM Runtime，由 Host 管理独立工作进程。支持顶层 `await` 和 `Promise.all`，不提供 Node 全局对象、模块导入、原生文件/网络 API 或 `console.*`。使用 `observe.result(result)` 登记未经修改的完整工具结果或捕获的工具错误；对派生值使用 `observe.text(value)`，对图片使用 `observe.image(value)`。观察只选择传给模型的证据，不代表已经读取或检查；没有 `out` 别名。文件、命令、网络等操作只能经显式允许 `programmatic` 的 `tools.NAME(input)` 调用，并保留工具自身的权限和安全检查。工具结果是统一 envelope，原始文件文本取 `result.data.results[0].text`，而不是带行号展示的 `content`。

`code_exec`、`code_exec_wait`、`question` 和仅限直调的工具不能在 cell 内调用。普通外部 MCP 默认支持程序化调用，明确限定直调的工具仍走直调。开启 Code Mode 时用 `tools.tool_search` 搜索延迟加载的工具；SDK 单独提供匹配定义，无需观察结果，也不会改变当前 cell 的工具列表。发现的工具从下一轮模型请求起可用。关闭 Code Mode 时直接调用 `tool_search`。所有工具调用必须等待完成。语言隔离不替代 Host 的文件权限、进程与操作系统沙箱策略，也不使有写入权限的工具变为只读。输入和文本输出各限 1 MiB，每 cell 最多 128 次工具调用；同步 JavaScript 执行预算为 120 秒，异步工具等待不消耗该预算，cell 不设固定墙钟总时限。取消、超时或结果超限可能发生在部分操作完成之后；失败不会回滚已完成修改。

启动后台进程后，使用返回的 `processId` 调用 `exec_wait`，默认等待，也支持 `action: "write"` 与 `action: "cancel"`。cell 内等待仍遵守工具自身超时及 Host 策略。`exec` 不接受旧的 `action` 参数。首次等待默认 30 秒，`exec_wait` 的等待默认 60 秒；两者最多等待 300 秒。显式传入低于 10000 ms 的 `yieldMs`（包括 0）按 10 秒等待窗口处理，进程提前结束则提前返回。取消等待不会终止进程，等待窗口也不会延长执行总超时。

进程退出并完成输出收尾后，不再占用 Local Host 的进程启动槽位。未领取的终态结果单独有界保留；需要输出时请及时用 `exec_wait` 领取，较早的结果可能被淘汰。

后台 cell 属于 Session 温资源。`code_exec` 首次默认等待 30 秒，`code_exec_wait` 也默认等待 30 秒；显式等待值不改变内部工具的等待窗口。`cell.yield_control()` 只结束当前等待并返回已有输出，JS 继续后台执行；也可通过首行 `// @options: {"yieldMs":30000}` 设置首次等待窗口；输出预算由 Runtime 固定控制。返回 `cellId` 后直接调用 `code_exec_wait` 获取增量或终态，`action` 默认 `poll` 等待，传 `action: "cancel"` 才显式终止。当前 Execution 结束或取消不会终止已登记的 cell；后续 Execution 可从保留资源提示接管。Session 资源回收、超时或 Host 退出会终止 cell，进程重启不恢复 JS 执行状态。终态结果仅有界缓存，重复领取带 `cached: true`。

后续 Execution 可以等待后台 cell 并收取结果，但不会把自己的协作身份授予该 cell。原 Execution 结束或取消后，旧 cell 发起的新 `agent_*`、`whiteboard` 调用和新的工具审批请求会被拒绝。

临时资源句柄带类型前缀：`cellId` 为 `c_` 加 12 位小写十六进制字符，`processId` 为 `p_` 加 12 位小写十六进制字符。请完整原样使用工具返回的 ID，不要截断或互换。cell 仅通过 `code_exec_wait` 接管，进程仅通过 `exec_wait` 控制；传错类型会返回 `MAR_AGENT_RESOURCE_HANDLE_TYPE_MISMATCH` 和对应工具提示，不会自动转调。前缀不代表资源仍存活或有权访问，原有 Session 归属和清理规则不变。

进程等待会在窗口内聚合 stdout/stderr，直到进程完成输出收尾或等待到期；新日志不会提前结束模型等待。Web 命令卡可实时显示有界日志预览，不增加模型往返，也不消费最终工具输出。取消与用户补充仍可提前结束等待，进程继续运行。

Web 会话将整次 `code_exec` 展示为命令卡，保留原始 JavaScript 和本次调用输出，不拆解内部工具；内部进程的实时日志在外层代码卡上显示，cell 返回 running 后由同次执行的活动等待卡接续显示，最终以本次正式工具结果为准。`code_exec_wait` 同样以命令卡显示等待或取消结果；命令卡返回不表示 yield 后的后台 cell 已结束。

## 本地 SDK 与 CLI

`@myagentroam/agent` 可作为 TypeScript SDK 直接嵌入，也提供唯一命令 `maragent`。CLI 使用当前用户 HOME 下的 MAR 自有模型目录，不读取 Server 模型配置，也不会自动发现 Claude、Codex 或 OpenCode 配置。模型可配置为静态 API Key 或 `CODEX_AUTH_FILE` 凭据来源；仅当用户为当前命令显式传入 `--codex-auth-file PATH` 时，CLI 才只读加载该 Codex ChatGPT OAuth 文件。文件路径和 Token 不会写入模型目录、Session、日志或事件，CLI 也不会刷新或回写该文件。使用 `maragent --help` 查看运行、恢复、会话和模型管理命令。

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

该示例只展示终态；需要增量事件时遍历 `session.run(...)` 返回的 execution handle，并在结束时等待 `result()`。自定义 Host 必须自行提供其声明的能力和权限边界；LocalAgentHost 不替代操作系统隔离。

下一步：[Agent 不可用或模型缺失](runner-troubleshooting.md)。

图片生成与桌面工具由 Node 提供。独立 SDK/CLI 保留通用工具与自定义 Skill，但不默认提供这两类能力；其他宿主需要自行集成。
