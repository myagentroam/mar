---
title: Production Deployment and Reverse Proxy
lastUpdated: 2026-12-12
---

# Production Deployment and Reverse Proxy

Production uses MySQL, Server with built-in Web, and optionally an HTTPS reverse proxy; no separate product Web or Nginx service is needed. Nodes connect outbound to Server. Optional LAN UDP for ordinary Workspace direct connections is described in [Network, TLS, and WebSocket](network.md).

## Before you begin

Complete [Install Server and Web](../getting-started/server-installation.md), and ensure you control the domain, certificate, and reverse proxy.

1. Set `MAR_PUBLIC_ORIGIN` to the exact HTTP/HTTPS origin used by browsers. Keep the page, API, and WebSocket on this same origin.
2. Compose mounts `./data` from its deployment directory for persistent Server data such as `skills/` and `logs/`. Protect this directory and include it in backups.
3. Set `MAR_SERVER_SSH_DIR` to the absolute `.ssh` path of a dedicated deployment account. Compose mounts the directory read-only at `/home/node/.ssh`; include only credentials needed for Server to read Skill sources. The host UID should match the container's default `node` UID, `1000`.
4. Proxy the complete site to host port `5190`, mapped to the Server listener. It serves Web, public `/docs/`, API, and WebSocket traffic. Preserve `Upgrade` and `Connection` headers and allow timeouts long enough for Agent runs and terminals.
5. Expose only the intended Server entry point; keep MySQL and internal components private. For direct HTTP, configure `MAR_SERVER_BIND_ADDRESS` and `MAR_SERVER_PUBLIC_PORT`. With a local HTTPS proxy, loopback binding can remain. HTTP is plaintext; use HTTPS on untrusted networks.

For example, after configuring your own TLS certificate and defining `$connection_upgrade` in the Nginx `http` block, proxy the site as follows:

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

If not already defined, use `map $http_upgrade $connection_upgrade { default upgrade; '' close; }` in `http {}`. Other proxies need equivalent WebSocket forwarding and should not cache real-time responses. This is a configuration example, not a complete TLS server block.

Expose only the intended Server entry point. Keep MySQL, internal components, Node private storage, SSH keys, and deployment environment files private. Configure `MAR_SERVER_BIND_ADDRESS` and `MAR_SERVER_PUBLIC_PORT` for direct HTTP; retain loopback binding when using a local HTTPS proxy. HTTP is plaintext, so HTTPS is recommended on untrusted networks.

Verify login through the configured entry point, public documentation, Node connectivity, and—when appropriate—Agent responses and terminal connections. Refresh a deep `/docs/...` link directly to confirm the proxy serves it. For failures, start with [Network, TLS, and WebSocket](network.md) and the proxy and container health logs.
