---
title: Manage Users, Organizations, and Roles
lastUpdated: 2026-12-25
---

# Manage Users, Organizations, and Roles

An active Enterprise License is required to manage organizations, users, and roles. Community provides only the fixed administrator and personal resources. The user list is paginated (20 per page) within your authorized scope; the full organization tree is shown. A visible management entry does not grant access to every organization or resource.

Create the organization tree first, then create users and assign each to one organization. Choose Member, Organization Administrator, or System Administrator for the required management scope. System administrators belong to the root organization.

System administrators can click **Edit** for the fixed `admin` account in the user list to change its display name and email without interrupting its existing console or terminal connections. Its username, System Administrator role, and root organization cannot be changed. Recovery protection still prevents deletion, disabling, demotion, or removal of its local password; password reset remains unavailable in user management. To change its password, use that account's account security settings.

Assign Nodes and Workspaces to a person or organization. Only organization resources can be shared. Use resource access management to grant the narrowest required user, organization, or enterprise access.

Wait for the result before closing the user form. If saving fails, correct the entries and try again. If the result is unclear, refresh the user list and look up the username before creating another account.

Creating a user or resetting a regular user's password displays the temporary password only once. Deliver it securely; the user must change it at first sign-in. Resetting also revokes that user's existing sign-in sessions.

Enterprise management requires a valid License; Community retains its fixed administrator and personal resources. In the frozen state, restore a valid License before attempting management writes. The root organization cannot be deleted. Removing a user or resource registration does not delete files on the Node host.

If a user or organization is missing, check your managed subtree. If a grant does not provide access, refresh the recipient's resource tree and verify the Node–Workspace organization relationship and the grant's current status.

## Grant access to a person

In the grant dialog for a Node, Workspace, model or connector, choose **User** and search by username, display name or email. Check the organization path to distinguish similar names. If the list fails to load, select **Refresh**. Suspended users cannot receive new grants. You can still revoke existing grants.

## Suspend, restore or delete a user

In **Users**, choose **Suspend** for a departing member. This blocks sign-in, revokes sessions, API keys and unused registration tokens, and pauses automations. Personal data and existing grants are retained. Already accepted work may finish. You cannot suspend yourself or the fixed administrator.

Suspension also disconnects visitors using this account’s Mini App shares. After restoration, visitors can reopen a share link if it is still valid.

To bring someone back, choose **Restore**. The user must sign in again and obtain new keys or tokens as needed. Check current grants and credentials before manually enabling automations. Missed runs are not replayed.

Only a system administrator can permanently delete a suspended user. **Delete** is irreversible. Review the personal resources, automation history, conversation records and linked identities that will be removed from the Server. This does not erase files on Node hosts or revoke credentials with providers. If shared records still reference the account, keep it suspended. If SSO allows new accounts, block access at the identity provider before deletion.

## Remove an organization

Move all members (including suspended users) and child organizations first. Resolve SSO defaults, remaining mini apps and unused registration tokens. Choose **Delete** to see what still blocks removal. For unused Node registration tokens, wait until the latest expiry shown in local time. Choose **Delete** again to review the destination and counts before confirming. Organization resources, including credentials and secrets, move to the immediate parent. Inherited access may extend to sibling teams or the entire enterprise at the root. Grants targeting or scoped to the removed organization are revoked. An administrator can grant access to an affected [published template](conversation-templates.md) again without republishing.

Resolve name, connector source or scope conflicts before retrying. If the impact changed, reopen the confirmation. If the outcome is unclear, check the organization tree and resource owners before retrying.
