---
title: 部署 MyAgentRoam Server 与 Web
lastUpdated: 2026-12-12
---

# 部署 MyAgentRoam Server 与 Web

本指南使用产品根目录的 `compose.yaml` 部署 MySQL、SearXNG 和包含 Web 的 Server。开始前，先完成[部署前准备](prerequisites.md)，并确认你要自行负责数据库密码、外部访问地址和 TLS/反向代理配置。

## 正式部署

社区版与企业版使用同一套 Server/Web 安装。未激活时提供社区功能；导入有效企业 License 后，同一安装启用组织、用户、共享授权、SSO 和审计，无需替换镜像。希望用单机安装包启动时，参见 [npm 快速开始](npm-quick-start.md)。

两种授权状态都通过 `/console` 访问工作台、通过 `/docs/` 访问帮助。部署后请实际登录并完成一次工作区操作；仅 `/health` 成功不足以确认整套工作台可用。

正式部署的社区版和企业版都需要真实主机 UUID。容器须将宿主的 `/sys/class/dmi/id/product_uuid` 以只读方式挂载到 `/license-host/product_uuid`；源文件必须存在。原生部署可用 `MAR_LICENSE_HOST_PATH` 指定 UUID 文件。Linux 一键包改用 `/etc/machine-id`，可通过[管理员 API](../administration/license.md#linux-一键包的管理员-api) 激活；Windows 一键包仅支持社区版。

## 前置条件

需要当前发布版本的产品目录或镜像构建上下文，以及该主机的 Docker Compose 管理权限。

## 步骤

**启动前先限制网络访问。** Compose 默认只将 Server 绑定到 `127.0.0.1`；如需远程访问，首次管理员改密前仍只允许可信管理员访问。Compose 还会默认将 MySQL 的 `13006` 端口发布到宿主机所有地址；请用防火墙将它限制在可信管理网络，或改为仅本机绑定，不要对公网开放。Server 使用 Compose 内部网络连接数据库，无需公网访问该端口。

**先保护配置文件。** `.env` 包含数据库密码，不能提交到 Git、粘贴到对话或放到公开的 Web 目录。若文件已存在，请先安全备份，不要直接覆盖。

1. 在仅管理员可读的源码部署目录准备配置文件。如果已有 `.env`，保留原文件，对照 `.env.example` 补齐必需项。

   ```bash
   if [ ! -e .env ]; then cp .env.example .env; fi
   chmod 600 .env
   ```

   启动前填写必需配置：`MAR_PUBLIC_ORIGIN` 必须是浏览器实际访问的 HTTP/HTTPS Origin；为 `MAR_MYSQL_ROOT_PASSWORD` 和 `MAR_MYSQL_PASSWORD` 分别生成不同的强密码，并为 `MAR_SEARXNG_SECRET` 生成随机长值；`MAR_SERVER_SSH_DIR` 填已存在目录的绝对路径。应用密码会写入数据库 URL，须使用 URL 安全字符。模板不包含可用秘密，漏填时 Compose 会拒绝启动。

   仅本机访问或反向代理与 Server 在同一主机时，保留 `MAR_SERVER_BIND_ADDRESS=127.0.0.1`。只有需要其他主机直接连接时才更改绑定地址。`0.0.0.0` 会监听所有 IPv4 接口，请先限制允许访问的来源。首次 `docker compose up` 前核对 `MAR_SERVER_PUBLIC_PORT` 和 `MAR_PUBLIC_ORIGIN`；下文健康检查也要使用实际的监听地址和宿主机端口。

   `MAR_SERVER_SSH_DIR` 应是部署账号的 `.ssh` 目录；Compose 将其只读挂载到 Server。即使暂时不用 SSH 技能源，也需准备权限正确的空目录。

2. 检查该目录及私钥只允许部署账号访问。如果使用 SSH 技能源，在部署主机以部署账号验证对目标仓库的非交互读取；将下例中的地址替换为你有权访问的仓库：

   下例会连接外部仓库，且与 Server 的 SSH 技能源一样跳过主机指纹校验，存在冒充服务器的风险；仅对可信网络和仓库使用，不要把该选项设为全局 SSH 默认值。

   ```bash
   GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null' \
     git ls-remote 'git@<repository-host>:<owner>/<repository>.git' HEAD
   ```

   `.ssh/config` 中的 `IdentityFile` 应写成 `~/.ssh/密钥名`，不要引用容器内不存在的宿主机绝对路径。宿主机部署账号 UID 应与镜像内 `node` 用户 UID 一致（默认 `1000`），否则 OpenSSH 可能因所有权不匹配拒绝私钥。

3. 启动服务：

   ```bash
   docker compose up -d --build
   docker compose ps
   ```

4. 使用反向代理时，将 HTTPS 流量转发到统一 Server 的宿主机端口（默认 `5190`）；直接 HTTP 访问时确认已配置的宿主机端口可达；同时允许 Upgrade/WebSocket 请求，不要把 `/api/` 或 WebSocket 升级请求缓存。
5. 在 Server 主机检查健康状态：

   ```bash
   curl -fsS http://127.0.0.1:5190/health
   ```

6. 用浏览器打开 `MAR_PUBLIC_ORIGIN`。

**成功标志：** `docker compose ps` 显示 MySQL、SearXNG 和 Server 健康，并且你能从配置的 HTTP/HTTPS 站点打开 `/console` 登录。

## 失败排查

- MySQL 未健康：执行 `docker compose logs mysql`，确认密码变量已填写且 `13006` 未被占用。
- SSH 技能源不可读：确认 `MAR_SERVER_SSH_DIR` 是绝对路径、部署账号 UID 为 `1000`，并检查 `.ssh/config` 的 `IdentityFile` 在容器内仍指向 `~/.ssh/`。
- 登录页打开但请求失败：检查反向代理是否把 `/api/` 转到同一站点，以及 `MAR_PUBLIC_ORIGIN` 是否完全匹配外部地址。
- 节点无法连接：节点控制连接无需开放入站 HTTP API；检查节点到 `MAR_PUBLIC_ORIGIN` 的出站 HTTP/WS 或 HTTPS/WSS（HTTPS 时检查证书链）。

下一步：[首次登录与修改初始密码](first-login.md)；生产网络细节见[网络、TLS 与 WebSocket](../deployment/network.md)。

<a id="连接独立-node"></a>

## 连接独立节点

此部署中的 Server 只提供 Web 与 API，不包含节点。要使用工作区、Agent、文件、终端或托管对话，必须在工作主机另外[安装并注册节点](../deployment/node-installation.md)。托管和浏览器执行依赖也需配置在节点主机上。
