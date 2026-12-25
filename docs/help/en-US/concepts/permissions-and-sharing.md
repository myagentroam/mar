---
title: Users, Organizations, and Resource Access
lastUpdated: 2026-12-25
---

# Users, Organizations, and Resource Access

Community Edition has the fixed `admin` account and no limit on registered Nodes. An Enterprise license enables organizations, roles, resource sharing, SSO, and auditing.

| Role                                     | Scope                                                                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| System Administrator (`ADMIN`)           | System features and registration governance for all Nodes and Workspaces; resource use still requires ownership or authorization |
| Organization Administrator (`ORG_ADMIN`) | Permitted users and resources in the organization and its descendants                                                            |
| Member (`MEMBER`)                        | Personal resources and authorized organization resources                                                                         |

Nodes and Workspaces belong either to a person or an organization. Personal resources cannot be shared. Organization resources can be granted to users or organizations; selecting the root organization covers the entire enterprise, with no separate “entire enterprise” tier. A grant provides use of the corresponding resource but does not grant deletion, re-sharing, or ownership changes.

If you can open one Workspace but not the rest of the Node, you may have a Workspace-only grant. Confirm the selected account and organization, then ask the resource manager to check the grant. A missing session name in an audit record doesn't mean access was revoked.

In Admin, use **My** for personal resources and **Organization** for resources you manage in your organization and its descendants. Only system administrators see **All** for Nodes and Workspaces. For another user's personal resources, this allows only basic registration review and removal. [Check what removal affects](../administration/nodes-workspaces.md) before confirming.

Models, OAuth credentials, connectors, environment secrets, network proxies, apps, skill sources and MCP sources have no **All** view for other users' private resources. If you can manage only your own resources, there is no scope switch.

When a license is frozen, configured resources remain readable and normal work can continue, while management writes are restricted. Import a valid license to restore them.

Next: [Manage Users, Organizations, and Roles](../administration/users-organizations.md).
