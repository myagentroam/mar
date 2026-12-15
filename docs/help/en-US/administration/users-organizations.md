---
title: Manage Users, Organizations, and Roles
lastUpdated: 2026-12-16
---

# Manage Users, Organizations, and Roles

An active Enterprise License is required to manage organizations, users, and roles. Community provides only the fixed administrator and personal resources. The user list is paginated (20 per page) within your authorized scope; the full organization tree is shown. A visible management entry does not grant access to every organization or resource.

Create the organization tree first, then create users and assign each to one organization. Choose Member, Organization Administrator, or System Administrator for the required management scope. System administrators belong to the root organization.

System administrators can click **Edit** for the fixed `admin` account in the user list to change its display name and email without interrupting its existing console or terminal connections. Its username, System Administrator role, and root organization cannot be changed. Recovery protection still prevents deletion, disabling, demotion, or removal of its local password; password reset remains unavailable in user management. To change its password, use that account's account security settings.

Assign Nodes and Workspaces to a person or organization. Only organization resources can be shared. Use resource access management to grant the narrowest required user, organization, or enterprise access.

Wait for the result before closing the user form. If saving fails, correct the entries and try again. If the result is unclear, refresh the user list and look up the username before creating another account.

Creating a user or resetting a regular user's password displays the temporary password only once. Deliver it securely; the user must change it at first sign-in. Resetting also revokes that user's existing sign-in sessions. Before deleting users or organizations, move or remove owned resources and review inherited grants.

Enterprise management requires a valid License; Community retains its fixed administrator and personal resources. In the frozen state, restore a valid License before attempting management writes. The root organization cannot be deleted. Removing a user or resource registration does not delete files on the Node host.

If a user or organization is missing, check your managed subtree. If a grant does not provide access, refresh the recipient's resource tree and verify the Node–Workspace organization relationship and the grant's current status. Before deleting an organization, handle its child organizations, members, resources, and SSO references; consult the confirmation instead of assuming resources will be transferred automatically.
