---
title: 安装、配置和使用 Codex
lastUpdated: 2026-12-12
---

# 安装、配置和使用 Codex

在节点服务实际运行的账号下安装并登录 Codex，才能在工作台中使用它。其他账号的登录状态不会自动共享。

## 安装

以节点实际运行的服务账号执行：

```bash
npm install -g @openai/codex
codex --version
```

然后在同一账号下运行 `codex`，按提示使用 ChatGPT 账号登录或配置 Codex 支持的认证方式。安装和登录选项以 [Codex CLI 官方文档](https://developers.openai.com/codex/cli) 为准。节点使用不同的 `HOME` 时，其他账号的登录状态不可用。

## 步骤

1. 重启节点，等待节点详情更新“支持 Agent”，并确认其中列出 Codex。
2. 打开工作区并新建会话，选择 Codex 以及界面提供的模型、思考等级和权限。
3. 发送消息；需要整理上下文时，使用会话中显示的 Compact 操作。

**成功标志：** 会话显示 Codex 回复、工具记录或文件更改；刷新后仍能打开并继续该会话。

## 失败排查

- **节点未列出 Codex：** 以节点服务账号运行 `codex --version`，检查该账号的登录状态、`HOME` 和 `PATH`，再查看节点日志。
- **Usage 不可用：** 只有当前 Codex 登录方式支持查询时才显示账号用量；用量不可查询不影响对话。
- **原有 Codex 会话无法继续：** 首次发送会验证继续路径。若报错，先核实服务账号登录状态和工作区路径，再检查本机 Codex 状态；不要重复执行可能已完成的操作。

下一步：[Agent 排障](runner-troubleshooting.md)。
