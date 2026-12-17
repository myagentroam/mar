---
title: Community and Enterprise Licenses
lastUpdated: 2026-12-17
---

# Community and Enterprise Licenses

New deployments start in Community, managed by the fixed `admin` account, with no limit on registered Nodes. A valid Enterprise License bound to the Server host enables organizations, roles, resource sharing, SSO, and enterprise audit. A License activates features; it does not replace user or resource authorization.

The fixed Community administrator can also manage deployment settings under **Admin → System Configuration** without an Enterprise license. Configuring audit retention does not grant access to audit queries or exports. A frozen Enterprise license still blocks system configuration changes.

For formal deployments, a System Administrator opens **Admin → System Information → Version and License**, copies the request code, and sends it privately to the issuer. Paste the complete returned License document into **License Authorization**, import it, and verify enterprise name and expiry before creating enterprise resources. Linux Quick Start uses the administrator APIs below instead of displaying activation controls.

An expired or invalid License enters the frozen state. Existing configured sign-ins, Node reconnections, registered Workspaces, Agent sessions, files, Git, terminals, conversations, and audit remain available. Management writes for users, organizations, roles, resource ownership and sharing, SSO, Node or Workspace registration, and system settings are blocked. Import a valid License to restore management. Keep request codes and License documents private.

Formal deployments use the same program and image set; activation does not replace the installation. Both formal license states require the real host UUID; containers must mount it read-only, and startup fails if it is unavailable or invalid. License capabilities do not replace user and resource authorization.

## Administrator APIs for Linux Quick Start

This procedure is for **Linux Quick Start only**. The Windows package stays in Community Edition. For a Docker or native Server deployment, use **System Information** as described above. Keep request codes and license documents private.

On Linux, [npm Quick Start](../getting-started/npm-quick-start.md) defaults to Community and binds licenses to `/etc/machine-id`; npm and pnpm installations behave identically. System Information displays the actual license state without automatically requesting a code or showing import controls. After signing in as an administrator and completing the initial password confirmation, use these APIs on the same Server:

- `GET /api/license` reads the state; Linux Quick Start returns `activationAvailable=true` and `activationVisible=false`.
- `GET /api/license/request-code` returns `{ "requestCode": "MAR1.…" }`. Send that code privately to the issuer.
- `POST /api/license/import` accepts `{ "document": "complete License document" }` with `Content-Type: application/json`. Include the administrator session Cookie, its `x-csrf-token`, and an Origin matching the public Server entry point. Import is not supported through an address-bar GET or URL query parameters.

After a successful import, refresh the page and confirm that `/api/license` reports `ENTERPRISE_VALID`; neither the package nor existing data needs replacement. Expiry, invalid signatures and host mismatches retain Enterprise freeze behavior rather than reverting to Community through database edits. A missing, unreadable or invalid machine-id prevents startup with `LICENSE_HOST_UNAVAILABLE`. Reinstalling the OS or changing machine-id requires a replacement License. Do not publish machine-id, request codes, session credentials or License documents.

Windows Quick Start remains fixed Community, reads no host identity and exposes neither request-code nor import APIs.

## Why does formal Community deployment require a host UUID?

In formal deployments, Community and Enterprise use the same Server startup and host-identity mechanism.
Server derives a host fingerprint locally from the real UUID; Enterprise License
validation uses it to bind a License to that Server host. Community does not require
an Enterprise activation request or an online license-validation service.

This host-identity check is not an analytics upload. License verification is local;
to request Enterprise activation, an administrator deliberately sends the request
code (which contains the host fingerprint) to the issuer. Do not publish that code.
This does not imply that the entire product is offline: model providers, configured
integrations, and other network features have their own data flows.

Containers must mount the real host UUID read-only. A VM must expose a valid UUID;
missing or invalid identity blocks startup rather than falling back to a generated ID.
Moving Server to a host with a different UUID requires a replacement Enterprise License
bound to the new host. Community still requires the new host's valid UUID but no
Enterprise activation. Community is single-user and does not limit registered Nodes.

## Source licensing and permitted use

The EE author and licensor is **aCHAOS (achaosxyz@gmail.com)**. `ee/LICENSE` contains the full English MyAgentRoam Enterprise Source-Available License 1.0 (`MAR-ESAL-1.0`); the product root `LICENSING.md` explains its scope. It is not an OSI-approved open-source license. Independent Apache components and third-party materials retain their own licenses.

Community features are free for internal use, including a company's own commercial work and deployment on cloud infrastructure it controls. Enterprise features include organization and multi-user administration, enterprise roles and organizational permissions, shared-resource authorization, SSO, enterprise operation auditing and associated governance. Production use requires an Enterprise license, except for the limited frozen-state continuation specified in the terms; isolated non-production development and testing are also permitted.

An Enterprise license activates features, not redistribution, resale, third-party hosting, SaaS/API operation, OEM or white-label rights. Unactivated or activated status, free third-party access and source modifications do not create exceptions; there is no separate commercial or hosting authorization to purchase. Internal use of Chat does not constitute third-party hosting services. Your own independent code and output are not subject to the EE license merely because You use MAR. The full scope, exceptions and contribution terms are in `ee/LICENSE`.
