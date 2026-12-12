---
title: Deploy MyAgentRoam Server and Web
lastUpdated: 2026-12-12
---

# Deploy MyAgentRoam Server and Web

This guide uses the product root `compose.yaml` to deploy MySQL, SearXNG, and Server with Web. Before starting, complete [Before You Deploy](prerequisites.md) and be ready to manage database passwords, the public origin, and TLS/reverse-proxy configuration yourself.

## Formal deployment

Community and Enterprise use the same Server/Web installation. Community features are available without activation; importing a valid Enterprise license enables organizations, users, sharing, SSO, and auditing without replacing images. For a single-machine package, see [npm Quick Start](npm-quick-start.md).

Both license states use `/console` for the workbench and `/docs/` for help. After deployment, sign in and complete a Workspace operation; a successful `/health` check alone does not prove that the full workbench is ready.

Formal deployments require a real host UUID in both Community and Enterprise states. Containers must mount the host's `/sys/class/dmi/id/product_uuid` read-only at `/license-host/product_uuid`; the source file must exist. Native deployments can set `MAR_LICENSE_HOST_PATH` to the UUID file. For Linux Quick Start, use `/etc/machine-id` and the [administrator APIs](../administration/license.md#administrator-apis-for-linux-quick-start) for activation. Windows Quick Start is Community only.

## Procedure

**Restrict network access before starting.** Compose binds Server to `127.0.0.1` by default. If you need remote access, keep it limited to a trusted administrator until the initial password has been changed. Compose also publishes MySQL port `13006` on all host addresses by default. Use a firewall to restrict it to a trusted management network or bind it to loopback; do not expose it to the public Internet. Server connects to MySQL over the internal Compose network, so the database port does not need public access.

**Protect `.env` before starting.** It contains database passwords. Never commit it to Git, share it in a chat, or place it in a public Web directory. If the file already exists, back it up securely instead of overwriting it.

1. Prepare the configuration in a source deployment directory accessible only to administrators. If `.env` already exists, keep it and check `.env.example` for any required entries you need to add.

   ```bash
   if [ ! -e .env ]; then cp .env.example .env; fi
   chmod 600 .env
   ```

   Before starting, fill all required values: `MAR_PUBLIC_ORIGIN` must match the browser-facing HTTP/HTTPS origin; generate separate strong passwords for `MAR_MYSQL_ROOT_PASSWORD` and `MAR_MYSQL_PASSWORD` and a long random `MAR_SEARXNG_SECRET`; set `MAR_SERVER_SSH_DIR` to an existing absolute directory. The application password is embedded in a database URL, so use URL-safe characters. The template contains no usable secrets, and Compose refuses to start if required values are missing.

   Keep `MAR_SERVER_BIND_ADDRESS=127.0.0.1` for local access or a reverse proxy running on the host. Change the binding only if another host needs to connect directly. `0.0.0.0` listens on all IPv4 interfaces, so restrict access to trusted sources first. Check `MAR_SERVER_PUBLIC_PORT` and `MAR_PUBLIC_ORIGIN` before the first `docker compose up`. Use the actual listening address and host port in the health check below.

   `MAR_SERVER_SSH_DIR` should point to the deployment account's `.ssh` directory; Compose mounts it read-only. Create a correctly protected empty directory even if you do not use SSH Skill sources yet.

2. Restrict the directory and private keys to the deployment account. If using an SSH Skill source, verify non-interactive access as that account on the deployment host, replacing the example with a repository you are authorized to access:

   This command contacts an external repository and, like Server's SSH Skill source, skips host fingerprint verification. That permits server impersonation; use it only for trusted networks and repositories, and do not set this option as a global SSH default.

   ```bash
   GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null' \
     git ls-remote 'git@<repository-host>:<owner>/<repository>.git' HEAD
   ```

   In `.ssh/config`, use `~/.ssh/key-name` for `IdentityFile`. The host deployment UID should match the image `node` user UID (`1000` by default).

3. Start and inspect the services:

   ```bash
   docker compose up -d --build
   docker compose ps
   curl -fsS http://127.0.0.1:5190/health
   ```

4. When using HTTPS, proxy traffic to the unified Server host port (default `5190`). For direct HTTP, ensure the configured host port is reachable. Allow Upgrade/WebSocket requests and do not cache `/api/` or upgraded connections.
5. Open `MAR_PUBLIC_ORIGIN` in a browser.

**Success:** `docker compose ps` reports MySQL, SearXNG, and Server healthy, and you can sign in at `/console` through the configured HTTP/HTTPS site.

For failures, inspect `docker compose logs mysql`, verify the external origin, certificate chain, `/api/` proxying, and outbound HTTP/WS or HTTPS/WSS from Nodes. The Node control connection does not require a public inbound HTTP API; see [Network, TLS, and WebSocket](../deployment/network.md) for optional LAN direct-transfer UDP requirements.

Restrict access to `.env`, which contains database credentials. Never commit it, paste it into chats, or place it under the Web root.

Next: [First Sign-in](first-login.md). See also [Network, TLS, and WebSocket](../deployment/network.md).

## Connect an independent Node

This deployment's Server provides Web and API only; it does not include Node. To use Workspaces, Agents, files, terminals, or hosted conversations, [install and register Node separately](../deployment/node-installation.md). Configure hosting and browser-execution dependencies on the Node host, not in the Server image.
