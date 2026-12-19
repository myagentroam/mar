---
title: 部署前准备
lastUpdated: 2026-12-19
---

# 部署前准备

先选安装方式：希望在单台机器上快速试用，选择 [npm 快速开始](npm-quick-start.md)；需要自行管理数据库、Server 和网络入口，选择 Docker Compose 或独立部署。npm Quick Start 默认准备本机节点，但不会配置模型或外部 Agent；远程 HTTP/HTTPS 入口也需自行配置。

以下清单用于 Docker Compose 或自行管理 Server/MySQL 的安装。Quick Start 的组件准备和 UUID 规则不同，请按其专页操作；远程访问同样需要安全的网络入口。

正式部署的社区与企业状态都要求有效的真实主机 UUID。容器必须将宿主 `/sys/class/dmi/id/product_uuid` 只读挂载到 `/license-host/product_uuid`，源文件必须存在；原生正式部署可用 `MAR_LICENSE_HOST_PATH` 指定真实 UUID 文件。Linux 一键包改用 `/etc/machine-id`，可通过[管理员 API](../administration/license.md#linux-一键包的管理员-api) 激活；Windows 一键包仅支持社区版。

## 前置条件

- 一台可运行 Docker Compose 的 Server 主机，或能自行提供 MySQL 8.4、Server 和 Web 的运行环境。
- 一个供浏览器访问的 HTTP 或 HTTPS 地址；推荐在不可信网络使用 HTTPS，并由反向代理终止 TLS。
- 每台 Windows、Linux 或 macOS 工作主机安装 Node.js `>=22.13`，并为节点运行账号准备可读写的工作区。
- 托管对话需要具备 Bubblewrap 的 Linux 节点。只有需要执行模板内存上限时，才需[检查用户级 systemd 和 cgroup v2](../deployment/node-linux.md#conversation-hosting)。
- 使用内置 MAR Agent：不需要外部 Agent CLI，管理员须先[配置、启用并授权模型](../runners/mar-agent.md)，且当前用户处于所绑定凭据的作用域内。
- 使用 Codex、Claude Code 或 OpenCode：仅安装需要的 Agent CLI，并在同一节点服务账号下完成登录或模型服务配置。

## 检查清单

1. 为 Server 准备 `MAR_PUBLIC_ORIGIN`，例如 `https://mar.example.com`；它必须与浏览器实际访问地址完全一致。
2. 准备两个强密码：MySQL root 密码和 MySQL 应用账号密码。
3. 确认 Server 的 HTTP/HTTPS 入口可达，节点主机可向该地址发起对应的 HTTP/WS 或 HTTPS/WSS 出站连接。
4. 在每台节点主机用最终服务账号执行 `node --version`、`npm --version`。使用 MAR Agent 时，在管理页测试模型；使用外部 Agent 时再检查对应 CLI 版本。
5. 记录需要登记的真实工作区路径，不要将整个磁盘作为 `allowedRoots`。

**成功标志：** 所有节点主机都能解析并访问 Server 域名，且服务账号能进入目标工作区。

## 常见问题

- 浏览器与 `MAR_PUBLIC_ORIGIN` 不一致：登录或 WebSocket 可能被 Origin 校验拒绝；先统一协议、域名和端口。
- Agent 在交互终端可用、服务中不可用：通常是服务账号的用户目录或 `PATH` 不同，按[安装并注册节点](../deployment/node-installation.md)配置。

下一步：[部署 Server 与 Web](server-installation.md)。
