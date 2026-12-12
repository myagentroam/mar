---
title: Production Security Checklist
lastUpdated: 2026-12-12
---

# Production Security Checklist

- Match `MAR_PUBLIC_ORIGIN` to the browser-facing HTTP/HTTPS entry point; keep MySQL and internal components private. Set it explicitly behind an HTTPS reverse proxy. Otherwise Server sees only its internal HTTP listener and cookies do not automatically receive `Secure`. HTTP is plaintext; use HTTPS on untrusted networks.
- Replace the initial administrator password and review active sign-in sessions.
- Use dedicated, unprivileged Server and Node accounts. Restrict access to their private configuration directories.
- Keep `allowedRoots` narrow; review filesystem ownership, ACLs, symbolic links, and mounts.
- Give Server SSH credentials only the repository access required for configured sources; do not reuse personal or other production credentials.
- Encrypt and restrict access to database, Node, Workspace, Agent, and repository backups. Test restoration in an isolated environment.
- Grant organization roles, resource access, and secrets by least privilege; review OAuth mappings before enabling SSO.
- Monitor audit events and service logs without printing passwords, tokens, secrets, or License documents.
- Patch hosts, Node.js, reverse proxies, MySQL, Agent CLIs, and MyAgentRoam through controlled maintenance windows.
