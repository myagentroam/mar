---
title: 选择 Agent
lastUpdated: 2026-12-12
---

# 选择 Agent

新建会话时，先按项目现有工具链和账号配置选择 Agent。节点详情的“支持 Agent”只显示本机已安装、可运行且已配置的选项；选择器中显示的模型、思考等级和权限也以当前可用项为准。

| Agent       | 开始前确认                                             | 模型来源                                 | 适合的场景                               |
| ----------- | ------------------------------------------------------ | ---------------------------------------- | ---------------------------------------- |
| MAR Agent   | 管理员已启用模型并授权；当前用户也在绑定凭据的作用域内 | Server 中授权给当前用户的 MAR Agent 模型 | 内置工具、MCP、图片和 subagent           |
| Codex       | 节点服务账号可运行并已登录 Codex                       | 该账号当前 Codex 登录可用的模型          | 继续 Codex 会话、整理上下文              |
| Claude Code | 节点服务账号已安装并完成 Claude Code 登录或模型配置    | 该账号的 Claude Code 配置                | Claude Code 会话、计划和上下文用量       |
| OpenCode    | 节点服务账号的全局配置中已声明服务提供商和模型         | 该账号的 OpenCode 全局配置               | 使用 OpenCode 配置的模型、计划和思考等级 |

新会话按 **MAR Agent、Codex、Claude Code、OpenCode** 的顺序选择第一个可用项；已创建的会话不会因此换 Agent。一个工作区可以创建多个 Agent 会话，但不能把已有会话的原生历史转换成另一种 Agent；要换用其他 Agent，请新建会话。

MAR Agent 还要求模型使用授权和凭据作用域同时匹配。管理员管理模型的权限不代表可以使用模型，也不自动允许查看凭据详情。详情见[模型与凭据授权](mar-agent.md#配置使用授权)。

**成功标志：** 新会话选择器中出现所需 Agent 和模型；发送消息后，能看到该 Agent 的回复及工具记录。

查看 [MAR Agent](mar-agent.md)、[Codex](codex.md)、[Claude Code](claude-code.md) 或 [OpenCode](opencode.md) 的配置步骤。找不到选项时，参阅[Agent 不可用或模型缺失](runner-troubleshooting.md)。
