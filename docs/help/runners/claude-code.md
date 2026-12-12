---
title: 安装、配置和使用 Claude Code
lastUpdated: 2026-12-12
---

# 安装、配置和使用 Claude Code

在节点服务实际运行的账号下完成 Claude Code 安装和认证。MyAgentRoam 不会复制、转换或托管 Claude Code 的账号配置。

## 安装

以节点实际运行的服务账号执行，不要使用 `sudo npm install -g`。安装前先运行 `claude --version`：MyAgentRoam 当前只支持 `2.1.x`。若已有版本正在使用，不要直接覆盖；先与管理员确认。新装或已确认更新时，使用：

```bash
npm install -g @anthropic-ai/claude-code@2.1
claude --version
claude doctor
```

然后在同一账号下运行 `claude`，完成 Anthropic 登录，或按 [Claude Code 官方安装文档](https://code.claude.com/docs/en/setup) 配置支持的模型平台。Windows 可使用 WSL 或 Git for Windows；请按官方文档核实平台要求。

更换节点服务账号时，只迁移 Claude Code 必需的配置和认证，并限制为该账号可读。不要复制历史、缓存、项目会话或其他账号的完整用户目录。迁移后，在服务进程实际使用的 `HOME` 和 `PATH` 下运行 `claude --version`，重启节点，并确认节点详情列出 Claude Code。

## 可选配置

自定义上下文窗口时，在节点服务环境设置 `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS` 为正整数；未设置时默认按 Claude Code 常用 200000 tokens，并可读取该账号 Claude 配置中的同名环境值。

## 步骤

1. 重启节点，并在节点详情确认“支持 Agent”包含 Claude Code。
2. 新建会话，选择页面提供的模型、思考等级和权限。
3. 输入 `/plan` 制定计划；检查计划后关闭计划，或选择“执行计划”开始实施。

**成功标志：** 会话返回内容；若 Claude Code 提供上下文用量，页面会更新用量，计划卡也会显示继续实施的入口。

## 失败排查

- **节点显示不可用：** 在服务账号终端检查版本、认证、`HOME`、`PATH` 及网络。
- 上下文总量不符合你的模型：设置正确的 `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS` 后重启节点。
- 外部历史没有详情：确认 Claude Code 历史属于节点实际运行账号，再刷新会话。

下一步：[Agent 不可用或模型缺失](runner-troubleshooting.md)。
