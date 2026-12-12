---
title: 生产部署与反向代理
lastUpdated: 2026-12-12
---

# 生产部署与反向代理

生产环境由 MySQL、内置 Web 的 Server 和可选的 HTTPS 反向代理组成，不需要另装产品 Web 或 Nginx 服务。节点主动连接 Server；普通工作区局域网直连的可选 UDP 配置见[网络说明](network.md)。

## 前置条件

完成[部署 Server 与 Web](../getting-started/server-installation.md)，并拥有域名、证书和反向代理管理权。

## 步骤

1. 将 `MAR_PUBLIC_ORIGIN` 设为浏览器实际使用的 HTTP/HTTPS 入口，确保页面、API 和 WebSocket 使用同一 Origin。
2. Compose 会将部署目录下的 `./data` 挂载到 Server 数据目录，供 `skills/` 与 `logs/` 等持久数据使用。创建并保护此目录，并纳入备份。
3. 将 `MAR_SERVER_SSH_DIR` 设为独立部署账号的 `.ssh` 绝对路径。整个目录会只读挂载到容器 `/home/node/.ssh`，只放 Server 读取技能源所需的 SSH 凭据；宿主机 UID 应与容器 `node` 用户默认 UID `1000` 一致。
4. 将反向代理的整个站点转发至宿主机 `5190`。它映射到 Server 的 `5190` listener，统一提供页面、公开 `/docs/`、API 和 WebSocket。保留 WebSocket 的 `Upgrade`、`Connection` 请求头，并设置足以覆盖长时间 Agent 任务和终端连接的读取超时。
5. 只开放预期的 Server 入口，MySQL 和内部组件保持私有。直接 HTTP 部署可设置 `MAR_SERVER_BIND_ADDRESS` 与 `MAR_SERVER_PUBLIC_PORT`；使用本机 HTTPS 代理时可保留回环绑定。HTTP 是明文传输，不可信网络应使用 HTTPS。

Nginx 最小示例（证书配置按你的环境补充）：

```nginx
location / {
  proxy_pass http://127.0.0.1:5190;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $connection_upgrade;
  proxy_read_timeout 3600s;
}
```

如果外层 Nginx 没有定义 `$connection_upgrade`，在 `http {}` 中增加 `map $http_upgrade $connection_upgrade { default upgrade; '' close; }`。其他代理产品应配置等价的 WebSocket 转发，并关闭对实时接口的响应缓存。

**成功标志：** 所配置入口的登录、公开文档、节点在线状态、Agent 实时回复和终端都可用；直接刷新任意 `/docs/...` 文档链接仍能打开同一篇文档。

失败时先用[网络、TLS 与 WebSocket](network.md)检查，再查看容器健康与代理日志。
