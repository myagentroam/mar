---
title: Network, TLS, and WebSocket
lastUpdated: 2026-12-18
---

# Network, TLS, and WebSocket

Use the right connection path for browsers, Nodes, and Server, and expose only the ports you need. `MAR_PUBLIC_ORIGIN` must exactly match the scheme, host, and port that browsers use. Server supports HTTP/HTTPS, with WS/WSS for WebSocket. [npm Quick Start](../getting-started/npm-quick-start.md#remote-access) binds to loopback by default; environment variables can configure an external entry point.

Server serves Web, help, API, and WebSocket traffic on one HTTP listener. Expose HTTP directly or terminate TLS at a reverse proxy. The proxy must forward WebSocket Upgrade and allow connections to stay open for long Agent runs. Disable caching for authenticated API responses and upgraded connections. Keep Web, API, and WebSocket on the same public entry point; an HTTPS page must not connect to plaintext HTTP APIs or WS. Cookie `Secure` follows the public origin scheme. HTTP is unencrypted, so use HTTPS on untrusted networks.

Keep the TCP connection between Server and MySQL on a private network. Do not expose MySQL to the public Internet.

Nodes initiate outbound HTTP/WS or HTTPS/WSS connections and need no public inbound port. Authorized ordinary Workspace files, Git, and terminals may use a LAN connection when supported; conversations do not. When direct transfer is enabled, each direct connection takes its own UDP port from `directTransfer.udpPortRangeBegin..udpPortRangeEnd` (default `49152-49215`) and releases it on disconnect. Allow this range only from the browser's LAN, never from the public Internet. Setting both endpoints to the same port limits you to one direct connection at a time. Nodes on the same host can share a range or use separate ranges. If all ports are busy or blocked, the Server relay remains available, but an in-progress transfer may fail and need a retry.

**Check the connection:** After signing in, confirm that status updates appear, the Node stays online, and the terminal connects and can reconnect after a brief interruption.

If the connection fails, start with the symptom:

- **HTTP 502:** Check the reverse proxy's upstream address and port, then check the Server container's health.
- **Sign-in or CSRF check fails:** Compare `MAR_PUBLIC_ORIGIN` with the address in the browser and check the headers forwarded by the proxy.
- **A Node repeatedly goes offline:** Check DNS, system time, the certificate chain, proxy settings, and outbound firewall rules on the Node host. If the browser also fails to connect, repeat the checks from its network. See [Troubleshoot Node registration and connectivity](../troubleshooting/node-offline.md).

## Browser capabilities

The online workbench works over HTTP; internal UUID and SHA-256 do not depend on a secure context. Clipboard, PWA installation, Service Worker offline caching, system notifications, and Web Push depend on browser APIs, permissions, and external services. Unavailable capabilities degrade without blocking other operations. Ordinary external HTTP generally lacks secure-context browser capabilities; loopback addresses may be an exception. Configure an independent Web Push contact with `MAR_WEB_PUSH_SUBJECT` (`mailto:` or HTTPS); HTTPS sites default to their public origin when it is unset.
