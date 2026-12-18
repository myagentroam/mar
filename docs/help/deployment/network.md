---
title: 网络、TLS 与 WebSocket
lastUpdated: 2026-12-18
---

# 网络、TLS 与 WebSocket

让浏览器、节点和 Server 使用正确的连接路径，再按需要开放端口。`MAR_PUBLIC_ORIGIN` 必须与浏览器实际访问的协议、主机和端口完全一致。Server 可通过 HTTP/HTTPS 对外访问，WebSocket 分别使用 WS/WSS；[npm Quick Start](../getting-started/npm-quick-start.md#远程访问)默认只监听回环地址，也可通过环境变量配置外部入口。

| 链路            | 方向                      | 要求                                     |
| --------------- | ------------------------- | ---------------------------------------- |
| 浏览器 → Server | 入站 HTTP/WS 或 HTTPS/WSS | 地址与 Origin 一致；HTTPS 时证书可信     |
| 节点 → Server   | 出站 HTTP/WS 或 HTTPS/WSS | 不需要节点公网入站端口                   |
| 浏览器 → 节点   | 局域网 UDP                | 文件、Git 与终端直连，默认 `49152-49215` |
| Server → MySQL  | 内网 TCP                  | MySQL 不对公网开放                       |

Server 由同一个 HTTP listener 提供 Web、帮助、API 和 WebSocket。可直接使用 HTTP，也可由反向代理终止 TLS；代理必须转发 WebSocket Upgrade，并为 Agent 运行等长连接设置足够的超时。页面、API 和 WebSocket 应使用同一公开入口；HTTPS 页面不能连接明文 HTTP API 或 WS。Cookie 的 `Secure` 属性按公开入口协议选择。不要缓存需鉴权的 API 响应或已升级的连接。HTTP 不加密传输，在不可信网络中建议使用 HTTPS。

节点只主动连接 Server，不提供浏览器 HTTP API，也不需要公网入站端口。普通工作区的文件、Git 和终端可在能力与授权允许时使用局域网直连；对话不走此路径。启用直连后，每条直连都从节点私有配置 `directTransfer.udpPortRangeBegin..udpPortRangeEnd` 中独立占用一个 UDP 端口（默认 `49152-49215`），断开时释放。防火墙仅允许浏览器所在局域网访问该范围，不能向公网开放。将起止值设为同一端口时，最多只能同时建立一条直连。同机多个节点可共享范围或分配互不重叠的范围。端口用完或不可达时，连接可经 Server 中继，但已开始的传输仍可能失败，需要重试。

**成功标志：** 登录后实时状态会更新，节点在线，终端可以连接并在短暂断网后重连。

连接失败时，先按现象排查：

- **HTTP 502**：检查反向代理的上游地址、端口和 Server 容器健康状态。
- **登录或 CSRF 校验失败**：核对 `MAR_PUBLIC_ORIGIN`、浏览器实际访问地址和代理转发的请求头。
- **节点反复离线**：从节点主机检查 DNS 解析、系统时间、证书链、代理和防火墙出站规则。若浏览器也无法连接，在浏览器所在网络重复检查。详见[节点注册失败或离线](../troubleshooting/node-offline.md)。

## 浏览器能力

HTTP 下在线工作台可正常使用；项目内部 UUID 和 SHA-256 不依赖安全上下文。复制、PWA 安装、Service Worker 离线缓存、系统通知及 Web Push 是否可用，由浏览器提供的 API、权限和外部服务决定；不支持时按能力降级，不阻止其他操作。普通外部 HTTP 通常不具备这些安全上下文能力，回环地址可能例外。Web Push 联系地址由 `MAR_WEB_PUSH_SUBJECT` 独立配置（`mailto:` 或 HTTPS）；HTTPS 站点未配置时沿用公开 Origin。
