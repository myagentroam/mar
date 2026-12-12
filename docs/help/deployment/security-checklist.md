---
title: 上线安全检查清单
lastUpdated: 2026-12-12
---

# 上线安全检查清单

上线前逐项确认以下项目。发现不符合时，先完成修复，再开放服务：

- [ ] 已修改 `admin` 初始密码、限制管理员登录访问，并检查及撤销不再需要的登录会话。
- [ ] `MAR_PUBLIC_ORIGIN` 与浏览器实际访问的 HTTP/HTTPS 入口一致。使用 HTTPS 反向代理时必须显式设置；否则 Server 只看到内部 HTTP，Cookie 默认不会自动设置 `Secure`。HTTP 为明文传输，不可信网络使用 HTTPS。
- [ ] MySQL、内部组件和节点不直接暴露公网；仅开放配置的 Server 入口。
- [ ] 节点使用最小权限的非 root/非管理员服务账号；私有配置与 SQLite 仅该账号可读。
- [ ] `allowedRoots` 只列出必要工作目录。
- [ ] Agent 登录状态、模型服务配置和密钥不提交到 Git，也不粘贴到 Agent 消息或日志。
- [ ] Server 使用独立部署账号；只读挂载的 `.ssh` 仅含读取技能源所需的密钥和配置，不复用个人或其他生产系统凭据。
- [ ] 密钥按个人、节点或组织的最小作用域维护，组织继承范围符合预期，并删除不再需要的值。
- [ ] 启用 SSO 前已核对 OAuth 用户与组织映射，避免错误授予资源访问权限。
- [ ] 已加密备份 Server、节点、工作区与 Agent 必要数据，并在隔离环境验证恢复流程。
- [ ] 已安排维护窗口，持续更新主机、Node.js、反向代理、MySQL、Agent CLI 与 MyAgentRoam。

完成后定期检查[账户安全](../administration/account.md)、[节点与工作区](../administration/nodes-workspaces.md)和[操作审计](../administration/audit.md)。
