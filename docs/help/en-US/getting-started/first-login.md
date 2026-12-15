---
title: First Sign-in and Password Change
lastUpdated: 2026-12-15
---

# First Sign-in and Password Change

If your team already gave you an account, follow its sign-in instructions instead of using the initial administrator password.

A new database creates the administrator account `admin` with a unique random password. You must change it before accessing business data. Restarting or upgrading does not reset an existing password or recreate the file.

**Restrict access to trusted administrators until you change the password.** Read `initial-admin-password` privately on the Server host. Do not share its contents in logs, scripts, or support requests. Delete the file after changing the password.

- Docker Compose: run `docker compose exec server cat /var/lib/myagentroam/initial-admin-password` in the deployment directory.
- npm Quick Start: open `server-data/initial-admin-password` under the deployment directory (default: `~/.myagentroam/quick-start/`).
- Other deployments: look in `MAR_DATA_DIR` (default: `./data` relative to the Server working directory).

## Steps

1. Sign in as `admin` with the initial password.
2. Enter the current password, a new password, and its confirmation. The new password must contain 8–1024 characters.
3. Submit to open the Work page. Use the new password next time you sign in.

**Success:** the Work page opens and previous browser sessions are invalidated.

## Troubleshooting

Network or server failures while checking sign-in status show an error without signing you out or clearing the current page. On first opening, neither the sign-in form nor business content appears until verification completes; refresh after connectivity recovers. The sign-in page appears only when Server explicitly confirms you are not signed in.

If startup reports an existing password file for a new database, verify that the data directory belongs to this database. Move the file to a secure location only if it is obsolete, then restart. Existing accounts do not get a new file.

If the password is lost, run the administrator reset command on Server and provide the replacement through `MAR_RESET_PASSWORD`. There is no public HTTP reset endpoint.

Next: [Connect Your First Node](connect-node.md).
