---
title: npm 快速开始
lastUpdated: 2026-12-20
---

# npm 快速开始

想在一台电脑上运行 MyAgentRoam，可以用 npm 安装 Server、专用 MySQL、默认启用的本机节点，以及可选的 SearXNG 搜索服务。默认只在本机通过 HTTP 访问，不会安装为系统服务。需要自行管理数据库时，请看 [Docker Compose 部署](server-installation.md)。

- **准备环境**：需要 Node.js 24.12 或更高版本、npm 和可下载组件及浏览器的网络。请用普通账号操作，安装和初始化不会安装系统包或请求提权。
- **已验证平台**：Linux x64 需要 glibc 2.28 或更高版本、`tar` 和 `dpkg-deb`；Windows x64 需要 `tar`。其他平台组合尚未完成验证。
- **授权方式**：Linux 默认使用社区版，可通过[管理员 API](../administration/license.md#linux-一键包的管理员-api) 激活企业版，npm 和 pnpm 的行为相同。Windows 一键包仅支持社区版。

## 安装与启动

当 npm Registry 中已有 Server 包及其所需依赖后，以普通用户运行：

```bash
npm install @myagentroam/server
npx --no-install mar-server setup
npx --no-install mar-server run
```

`run` 会打印本机访问地址。使用期间保持终端开启。要停止服务，按 `Ctrl+C` 并等待子进程退出。同一数据目录不能同时执行 `setup` 和 `run`。

### 安装选项和常见问题

在安装目录执行 `npx --no-install mar-server --help` 可查看命令，不会启动服务。

- `setup` 会初始化专用数据库，不使用已有 MySQL，也不接受 `MAR_DATABASE_URL`。缺少组件时需执行 `setup`，仅运行 `run` 不会下载组件。
- 给 `setup` 加上 `--no-searxng` 可跳过本地搜索。搜索安装失败也会保留已准备好的其他组件。
- 加上 `--no-node` 可跳过本机节点，可与 `--no-searxng` 组合使用。npm 仍会安装相关依赖并准备 Chromium。以后需要启用节点时，先停止 `run`，在 `server.json` 中将 `node.enabled` 改为 `true`，保留身份字段，再执行 `setup`。
- 安装失败时，检查是否禁用了安装脚本，或用了 `npm_config_build_from_source=true` 强制源码编译。Linux x64 的终端依赖已有预编译包，但其他依赖仍可能需要构建工具。

Linux 启动要求 `/etc/machine-id` 可读且包含有效的非全零 32 位十六进制身份；缺失或无效时报告 `LICENSE_HOST_UNAVAILABLE`，不会自动生成替代值。重装系统或变更该身份后，已有企业 License 需要重新签发。激活不替换一键包或重建已有数据。

Windows 一键包的本机节点使用 IPv4 直连；如果只能通过 IPv6 连接，文件和终端流量会回退到 Server 中继。

## 登录并开始工作

按[首次登录与修改密码](first-login.md)立即修改初始管理员密码。等待本机节点显示在线，再在部署目录的 `workspace` 下[登记工作区](register-workspace.md)。本机节点默认只允许登记该目录范围内的工作区，不会自动启用对话承载。[开始会话](first-agent-session.md)前还需配置模型和凭据；节点在线或 `/health` 成功并不代表 Agent 已能执行。

本机节点的默认允许目录仅为本部署的 `workspace/`。如需使用其他项目，先停止 run，只编辑部署数据目录内 `node-data/node.json` 的 `allowedRoots` 数组，填写一个或多个绝对路径，然后重新 run。例如 Unix 可用 `"allowedRoots": ["/home/alice/project", "/srv/work"]`，Windows 可用 `"allowedRoots": ["C:\\Projects", "D:\\Work"]`。不要覆盖整个文件或删除 `nodeId`、凭据及 `serverUrl` 等身份字段。允许目录不会提升操作系统账号权限；账号仍需有相应文件权限。npm 程序安装目录与部署数据目录不同，后者默认为 `~/.myagentroam/quick-start/`，也可由 `--config` 指定。

首次注册失败后，可停止并重新 `run`：若 `node.json` 只有注册令牌、尚无身份，系统会复用未使用的有效令牌，或替换已过期但未使用的令牌，保留允许目录和数据配置。若报告 `QUICK_START_NODE_BOOTSTRAP_RECOVERY_REQUIRED`，说明令牌已使用或状态无法确认，系统不会自动重复登记。请保留 `node-data/node.json`，从备份恢复已有身份，或先核对并处理管理页面中的上次登记；不要直接删除配置或数据目录。身份字段残缺会报告配置无效，不会自动重置身份。

## 远程访问

默认本机访问不是使用场景限制。Quick Start 支持外部 HTTP/HTTPS；setup 不会配置域名、TLS、防火墙或访问控制。HTTPS 需由代理或隧道提供，建议用于不可信网络；HTTP 为明文传输。入口须支持 WebSocket。

开放外部访问前，先在本机完成[首次登录并修改初始密码](first-login.md)。如必须远程登录，先用 VPN 或防火墙仅允许可信管理员访问。

run 默认监听 `127.0.0.1`。设置 `MAR_SERVER_HOST` 可调整监听地址，设置 `MAR_PUBLIC_ORIGIN` 可指定浏览器实际使用的 HTTP 或 HTTPS Origin（含非默认端口，不含路径）；Cookie 策略随公开入口协议选择。例如在 Bash 中执行 `MAR_SERVER_HOST=0.0.0.0 MAR_PUBLIC_ORIGIN=http://192.168.1.10:5190 npx --no-install mar-server run`，其中端口应替换成 `server.json` 的 `serverPort`。Windows 可在当前终端设置相同环境变量。反向代理或隧道转发须与该 Origin 一致；不要关闭 Origin 校验绕过配置问题。受管 MySQL、搜索和本机节点的内部连接不会因此全部对外开放。网络与浏览器能力边界见[网络、TLS 与 WebSocket](../deployment/network.md)。

<a id="更新-server-与受管-node"></a>

## 更新 Server 与本机节点

**直接更新要求当前版本不低于 `0.17.0`。** 更早的安装请先通过兼容的中间版本分步更新到 `0.17.0`，每一步都要启动并确认数据完整后再继续。每次更新前先[备份并验证可以恢复](../deployment/backup-restore.md)。数据库迁移后如需回退，请恢复配套的备份和程序版本。

1. 正常停止 run，等待其管理的进程全部退出。
2. 在原 npm 安装目录安装目标 Server 版本，例如 `npm install --save-exact @myagentroam/server@X.Y.Z`，将 `X.Y.Z` 替换为已发布且依赖齐全的目标版本。
3. 用原配置重新执行 `npx --no-install mar-server run`；此前使用 `--config` 时继续传入同一路径。刷新浏览器并确认原节点、工作区和终端可用。

节点随 Server 的精确依赖一起更新，不单独使用节点管理中的推送升级。不要删除部署目录、重建节点身份或修改 `allowedRoots` 来完成更新；重复 setup 不是更新 npm 程序的方式。独立节点的升级流程见[升级 MyAgentRoam](../deployment/upgrade.md)。

以上步骤更新 Server/节点的 npm 程序，不会自动升级已有的受管 MySQL 或搜索组件。更新前核对目标版本的发行说明；若要求组件迁移，按该版本说明操作，不要手工删除安装记录来强制重装。

如需升级本地受管搜索，先停止 `run` 并备份 `server.json`，再用同一个配置运行 `npx --no-install mar-server setup`。如果此 npm 版本提供兼容升级，`setup` 会在新目录准备并验证搜索，保留原端口与设置，成功后才切换。失败可直接运行旧搜索或重试 `setup`。如需回退，停止 `run` 后只从备份恢复 `search.installation`；旧组件仍在原目录。外部或已禁用的搜索不会升级。

如需修复本地受管搜索的程序文件，先停止 `run`，再用相同的配置运行 `npx --no-install mar-server setup --reinstall-searxng`。即使已是当前版本，也会在新目录重装；不运行 MySQL 或节点的准备流程。重装沿用原端口与设置；原设置文件不存在时使用默认设置。失败会以非零状态退出并保留原安装记录。旧目录不会自动删除。此命令不适用于外部或已禁用的搜索。

## 数据与可选搜索

默认私有配置、凭据和组件数据位于 `~/.myagentroam/quick-start/`。如需其他私有位置，setup 和 run 均传入相同的 `--config /path/to/server.json`。请保护并备份该目录。重复 setup 保留凭据、节点数据、工作区及其他组件版本。本机节点程序随 Server 依赖更新，不使用独立升级或活动入口。

`server.json` 的 `search` 对象只有 `managed`、`disabled`、`external` 三种模式。Windows 不支持受管 SearXNG；如需搜索，可使用外部服务。如需使用已有 SearXNG，停止 run，只将 `search.mode` 改为 `"external"`、将 `search.url` 改为服务地址，保留已有的 `search.installation` 记录，再重新启动。该服务必须允许 JSON 搜索。外部服务或已安装的受管搜索暂时不可用时，搜索调用会报错，不会隐藏工具或回退到其他地址。服务恢复后可直接重试，无需重启 Server。禁用搜索或尚未安装受管搜索时不提供客户端搜索；`web_fetch` 和模型托管搜索是独立能力。`--no-searxng` 不会清除外部地址。

如果受管搜索进程启动失败或已经退出，Quick Start 不会自动拉起它。处理启动问题后，重新执行 `run`。禁用后如需重试本地搜索，停止 run，将搜索模式设为 `managed`，保留已有 `installation` 记录，再运行 setup。不受支持的平台请保持禁用并改用外部地址。独立管理节点参见 [节点安装](../deployment/node-installation.md)，正式运维参见[生产部署](../deployment/production.md)。
