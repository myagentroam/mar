---
title: 配置项参考
lastUpdated: 2026-12-28
---

# 配置项参考

| 配置                                                 | 位置          | 用途                                                                                    | 是否敏感/重启          |
| ---------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------- | ---------------------- |
| `MAR_PUBLIC_ORIGIN`                                  | Server 环境   | 浏览器实际访问的 HTTP/HTTPS Origin、OAuth 回调                                          | 否；改后重启 Server    |
| `MAR_SERVER_HOST`                                    | Server 环境   | Server 监听地址；Quick Start 默认 `127.0.0.1`，可设为 `0.0.0.0` 对外监听                | 网络相关；重启 Server  |
| `MAR_SERVER_BIND_ADDRESS` / `MAR_SERVER_PUBLIC_PORT` | Compose 环境  | 宿主机发布地址 / 端口，默认 `127.0.0.1` / `5190`；直接 HTTP 可自行开放预期入口          | 网络相关；重建 Server  |
| `MAR_SECURE_COOKIES`                                 | Server 环境   | 默认按公开入口协议选择 Secure；仅需要显式覆盖时设置 `true` / `false`，HTTP 无需额外关闭 | 安全相关；重启 Server  |
| `MAR_WEB_PUSH_SUBJECT`                               | Server 环境   | VAPID 联系地址，接受 `mailto:` 或 HTTPS，与站点协议独立；未配置时复用 HTTPS 公开 Origin | 否；重启 Server        |
| `MAR_DATABASE_URL`                                   | Server 环境   | MySQL 连接                                                                              | 是；改后重启 Server    |
| `MAR_DATA_DIR`                                       | Server 环境   | Server 本地持久数据根目录                                                               | 路径敏感；重启 Server  |
| `MAR_SERVER_SSH_DIR`                                 | Compose 环境  | 宿主机部署账号的完整 `.ssh` 绝对路径                                                    | 敏感；重建 Server      |
| `MAR_SEARXNG_SECRET`                                 | Compose 环境  | 内置 SearXNG 必填的长随机服务密钥                                                       | 是；重建 SearXNG       |
| `MAR_SKILL_CACHE_MAX_BYTES`                          | Server 环境   | 技能缓存容量上限，默认 10 GiB                                                           | 否；改后重启 Server    |
| `serverUrl`                                          | 节点私有 JSON | 节点连接的 Server 地址                                                                  | 否；重启节点           |
| `allowedRoots`                                       | 节点私有 JSON | 可登记工作区根目录                                                                      | 否；重启节点           |
| `dataDirectory`                                      | 节点私有 JSON | 节点 SQLite、升级等私有数据根目录                                                       | 路径敏感；重启节点     |
| `directTransfer.udpPortRangeBegin`                   | 节点私有 JSON | 局域网直连 UDP 范围起点，默认 `49152`                                                   | 防火墙相关；重启节点   |
| `directTransfer.udpPortRangeEnd`                     | 节点私有 JSON | 局域网直连 UDP 范围终点，默认 `49215`                                                   | 防火墙相关；重启节点   |
| `conversationHosting.enabled`                        | 节点私有 JSON | 是否在 Linux 节点启用 Bubblewrap 对话；支持的节点可由管理页写入                         | 安全敏感；管理页热启停 |
| `conversationHosting.projectQuotaSocket`             | 节点私有 JSON | 可选，按对话设置 XFS 硬配额的 Unix 套接字绝对路径                                       | 路径敏感；重启节点     |
| `conversationHosting.storeDirectory`                 | 节点私有 JSON | `dataDirectory` 内的对话相对目录；启用时必填                                            | 路径敏感；重启节点     |
| `conversationHosting.inactiveRetentionDays`          | 节点私有 JSON | 自动永久清理非活跃对话的阈值，默认 60，范围 1–365 天                                    | 数据保留；重启节点     |
| `computerUse.enabled`                                | 节点私有 JSON | 是否授权节点使用受管 Cua Driver 控制交互桌面，默认关闭                                  | 安全敏感；管理页热启停 |
| `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS`                   | 节点服务环境  | Claude Code 上下文窗口显示上限                                                          | 否；重启节点           |
| `MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS`            | 节点服务环境  | 默认 `1`；设为 `0` 时要求 MAR Agent Web Fetch 校验 HTTPS 证书                           | 安全敏感；重启节点     |

按表中位置修改配置。若需重启或重建服务，完成后先检查服务健康状态。节点包版本检测与 Supervisor 安装读取各自运行账号的标准 npm 配置，不提供额外 Registry 配置项。Server 与节点使用不同运行账号时，分别配置各账号的 npm 环境；不要把 npm 凭据写入节点 JSON。

节点配置还会在首次注册后写入节点 ID 与凭据，应按敏感文件保护。密钥值请通过[环境密钥](../administration/secrets.md)配置，不要写入公开配置示例或 Git。

“系统配置 > HTML 预览域名”可指定不同主机名的 HTTP 或 HTTPS Origin（如 `https://preview.example.com`），须由管理员事先设置 Console 的 `MAR_PUBLIC_ORIGIN`，配置 DNS、HTTPS 时的 TLS，以及仅转发同一 Server 预览资源路由的反向代理。仅更换端口不隔离 Cookie。留空时使用控制台当前 Origin。请确保代理保留沙箱资源请求的 `Origin: null`，否则模块和数据请求可能失败。独立域名不会缩小文件访问范围：页面脚本仍可读取工作区内的其他可读文件。[仅预览可信的文件](../workbench/files.md)。

局域网直连 UDP 起止端口必须同时设置，范围限于 `1024..65535` 且最多包含 256 个端口。每条直连独占一个端口，断开时释放。同一工作台页面内，同一节点的多个工作区共用一条直连；不同浏览器标签页分别建连。主机防火墙只允许实际浏览器局域网来源访问对应范围。不配置时使用默认 `49152..49215` 共享端口池。同主机多个节点可共享端口池，也可配置互不重叠的范围。起止值相同时最多同时建立一条直连；需要并发直连时，请扩大范围并同步调整防火墙。端口池耗尽或不可达不会影响节点上线，受支持的文件和终端操作可使用 Server 中继，进行中的操作可能需要重试。

对话存储目录必须是 `dataDirectory` 内的非空相对路径，不能使用绝对路径、`.`、`..` 或越界片段。支持的在线 Linux 节点可由系统管理员在节点详情启用或禁用；启用会保留既有目录和保留天数配置，缺失时使用 `hosted-conversations` 与 60 天默认值，并立即生效。禁用保留现有目录、会话历史和文件；但只要有正在启动或执行任务的对话，节点就会拒绝禁用，不会取消用户对话。变更目录或保留天数前应停止节点、完成备份并确认不会留下另一份无人管理的数据。自动非活跃清理按阈值永久删除候选会话；用户确认删除对话后也会立即永久删除，不保留恢复期。

[配置 Linux 对话存储硬配额](#conversation-quota)。仅启用对话托管不会开启硬配额。

`computerUse.enabled` 缺失时按 `false` 处理，应通过节点详情开关管理。固定版本的 Cua Runtime 随节点安装或升级，由包管理器选择对应平台的可选依赖。开关只控制功能启停；不会下载或安装软件，也不执行 Runtime 或桌面权限检测。若实际工具调用报告缺少 Runtime，请重新安装节点并保留平台可选依赖。Cua 不使用旧版 `computerUse.runtimeExecutable`，也不会回退到 Python。

**SSH 技能源不校验主机指纹。** 即使配置了 `known_hosts`，Server 也无法据此识别冒充的 Git 服务器。只在可信网络上使用可信仓库。

读取 `git@host:owner/repo.git` 技能源时，Server 以自身运行账号执行非交互 Git 命令。Compose 将 `MAR_SERVER_SSH_DIR` 指向的部署账号完整 `.ssh` 目录只读挂载到 `/home/node/.ssh`。请使用绝对路径，确保部署账号 UID 与容器 `node` 用户的 UID 一致（默认 `1000`）。`IdentityFile` 应指向容器内可见的 `~/.ssh/` 路径。验证方法见[部署步骤](../getting-started/server-installation.md#步骤)。

技能内容自动保存到 `MAR_DATA_DIR/skills`，Server 日志自动保存到 `MAR_DATA_DIR/logs`；节点日志自动保存到 `dataDirectory/logs`，均不单独配置路径。Server 和节点日志按天或单文件 100 MiB 滚动并保留 7 天，同时继续写入标准输出。技能缓存预计用量超过上限的 80% 时 Server 写入告警日志；超过 90% 时停止新增收藏和收藏升级，但不影响读取或安装已有缓存。

只有正式部署需要有效的真实主机 UUID。正式部署中的容器须将宿主 `/sys/class/dmi/id/product_uuid` 只读挂载到 `/license-host/product_uuid`，且源文件必须存在；原生部署可用 `MAR_LICENSE_HOST_PATH` 指定真实 UUID 文件。Linux npm 快速开始使用 `/etc/machine-id`，管理员可通过 API 激活 License；Windows 快速开始固定为社区版。详见[许可证与授权](../administration/license.md)。

## SearXNG 全局搜索偏好

系统管理员打开「管理 → 系统配置」，在「SearXNG 配置」行点击「配置」。选择搜索引擎、搜索语言和安全搜索级别后点击「保存」。**设置对全站后续的内置搜索生效**，不需要重启，也不会更改模型自带的联网搜索。选择引擎会影响哪些外部服务收到查询；安全搜索效果取决于引擎支持情况。

重新打开对话框可核对已保存的选项。引擎留空表示沿用 SearXNG 默认选择。「恢复默认」只修改草稿，点击「保存」后才生效。若选项加载失败，请确认服务已启用、Server 能访问其配置接口，然后点击「重试」。

如果提示无法读取已保存的搜索设置，请重新选择或保留默认值，点击「保存」后再试。

**所选引擎是全站默认偏好，不是访问白名单。** 搜索词中指定的引擎或类别（例如 `!g` 或 `!images`）可能优先于默认偏好。系统会从默认选择中排除已不在列表中的引擎。指定了引擎时，如果无法读取列表或所选引擎全部被移除，内置搜索会暂停发送查询。列表恢复后可直接重试，也可重新选择引擎。即使列表加载失败，也可点击「恢复默认」再「保存」，让后续查询使用默认引擎。

若搜索引擎报错且没有可用结果，或返回的链接全部无效，内置搜索会提示失败，这不代表没有匹配的网页。请稍后重试；若持续失败，系统管理员可改选当前网络可用的引擎。部分引擎报错时，其他引擎返回的结果仍可使用。

## Linux 对话存储硬配额 {#conversation-quota}

**默认不开启。** 不配置 `conversationHosting.projectQuotaSocket` 时，节点不为对话配额统计文件总量，也不执行模板的总存储上限。单文件上传上限和磁盘空间不足保护仍然生效。启用后，每个对话的持久文件和私有主目录按实际分配的磁盘块共用[模板额度](../administration/conversation-templates.md)。临时消息附件不计入，保存到相关文件后才计入。若目标模板的上限低于当前占用，先释放空间再切换。

### 准备存储挂载点

先停止节点并[备份完整存储目录和数据库](../deployment/backup-restore.md)。示例使用 systemd，节点账号为 `mar-node`，`dataDirectory` 为 `/srv/mar`，独立 XFS 文件系统以 `prjquota` 挂载到 `/srv/mar/storage/conversations`，节点账号须能写入。保留现有数据目录，按实际部署替换下文的账号和路径。

**已有对话需离线迁移。** 不要直接覆盖挂载已有文件的目录，也不要让节点指向空目录启动。每个对话使用独立项目，先给该对话空的 `data` 和 `home` 目录分配同一个项目并开启项目继承，再复制数据。迁移时保留存储根目录的扩展属性 `trusted.mar.last-project`，其计数值不得低于已分配过的最大项目编号，包括已删除的项目。计数器缺失或落后可能导致无法新建对话。重启前请存储管理员核对项目分配和计数器，不能只复制文件。

### 安装配额程序并配置节点

使用对应版本源码，安装前核对 `mar-node/scripts/conversation-quota.socket` 中的 `SocketUser` 和 `conversation-quota@.service` 中的所有挂载路径。套接字仅允许节点账号访问。安装 C 编译器和 Linux 开发头文件后，在源码根目录执行：

```bash
cd mar-node/scripts
cc -O2 -Wall -o mar-conversation-quota conversation-quota.c
sudo install -D -m 0755 mar-conversation-quota /usr/local/libexec/mar-conversation-quota
sudo install -m 0644 conversation-quota.socket conversation-quota@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now conversation-quota.socket
sudo systemctl is-active conversation-quota.socket
```

最后一条命令应返回 `active`。将以下片段合并到节点私有 JSON，保留其他配置，再重启节点。套接字路径必须与 `ListenStream` 一致，不是 Server 环境变量。

```json
{
  "conversationHosting": {
    "enabled": true,
    "storeDirectory": "storage/conversations",
    "projectQuotaSocket": "/run/mar-conversation-quota.sock"
  }
}
```

### 验证是否生效

确认节点的对话托管可用，新建一个测试对话。在节点主机上执行：

```bash
findmnt -M /srv/mar/storage/conversations -o TARGET,FSTYPE,OPTIONS
sudo xfs_quota -x -c 'state -p' /srv/mar/storage/conversations
sudo xfs_quota -x -c 'report -pn' /srv/mar/storage/conversations
```

核对 XFS 挂载点、项目记账（`Accounting`）和强制执行（`Enforcement`）均为 `ON`，并确认项目硬上限与模板额度一致（报表默认单位为 KiB）。仅套接字处于活动状态不足以证明限额生效。已配置但检查失败时，对话托管不可用，不会自动降级。先检查挂载、套接字权限和项目分配，再重启节点。删除 JSON 配置项不会清除 XFS 已设置的硬上限。
