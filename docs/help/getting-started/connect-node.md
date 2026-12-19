---
title: 接入第一台节点
lastUpdated: 2026-12-19
---

<a id="接入第一台-node"></a>

# 接入第一台节点

使用 Docker Compose 部署或要接入其他工作主机时，请按本页操作。单独运行 Server 不能执行工作区任务。使用 [npm 快速开始](npm-quick-start.md)时，请先检查已自动准备的本机节点，**不要重复注册**。托管对话需要 Linux 和 Bubblewrap。如需限制内存，请[检查节点的用户服务](../deployment/node-linux.md#conversation-hosting)。

## 前置条件

- 已可登录 MyAgentRoam。
- 目标主机满足[部署前准备](prerequisites.md)中的节点条件。
- 你有权创建节点注册密钥，并可在目标主机的节点服务账号下安装和运行程序。

## 步骤

1. 在左侧工作区树空白处右键选择“注册节点”，或前往“管理 → 节点管理”选择同名操作。填写节点名称和归属后创建注册密钥。成功后会出现单独的确认窗口；关闭前复制并安全保存密钥，再按部署指引在目标主机使用。密钥只能使用一次，不要发给 Agent 或提交到 Git。
2. 在目标主机安装 `@myagentroam/node`，写入私有配置文件。
3. 以前台方式执行 `mar-node run --config <配置文件>`。
4. 回到“节点”页确认节点在线，再到“管理 → 节点管理”打开详情，核对平台、Node.js 版本和支持的 Agent。前台验证成功后，再配置 systemd、任务计划或 launchd 自启动。

**成功标志：** 节点详情显示正确的平台、Node.js 版本和支持的 Agent。

## 失败排查

- 注册中断：先[确认是否已登记](../troubleshooting/node-offline.md)。只有在尚未登记且原密钥失效时，才创建新密钥重试。
- 节点离线：检查 `serverUrl`、系统时间、到 Server 的出站 HTTP/WS 或 HTTPS/WSS，以及节点服务日志。
- Agent 未出现：使用实际运行节点的服务账号检查 Agent 安装、`PATH` 和登录状态。

下一步：[安装并注册节点](../deployment/node-installation.md)提供完整 Linux/Windows/macOS 指引；随后[登记工作区](register-workspace.md)。
