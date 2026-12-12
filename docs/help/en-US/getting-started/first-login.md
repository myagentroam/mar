---
title: First Sign-in and Password Change
lastUpdated: 2026-12-12
---

# First Sign-in and Password Change

If your team already gave you an account, follow its sign-in instructions instead of using the initial administrator password.

A new database creates the sole administrator account, `admin`, with the initial password `EanlRffYBYYo70pigl4y`. Change it immediately after signing in; business data and operations remain unavailable until then. This default is for first sign-in only; do not retain it in scripts, deployment records, or support requests.

**Restrict access until the password is changed.** Every new installation uses the same initial administrator password. Until you sign in and change it, allow access to Server only from the trusted administrator's computer or network. Do not expose a fresh instance to the public Internet or another untrusted network.

1. Sign in as `admin` with the initial password.
2. Enter the current password, a new password, and its confirmation. The new password must contain 8–1024 characters.
3. Submit, then sign in again with the new password.

**Success:** the Work page opens and previous browser sessions are invalidated.

Network or server failures while checking sign-in status show an error without signing you out or clearing the current page. On first opening, neither the sign-in form nor business content appears until verification completes; refresh after connectivity recovers. The sign-in page appears only when Server explicitly confirms you are not signed in.

If the password is lost, run the administrator reset command on Server and provide the replacement through `MAR_RESET_PASSWORD`. There is no public HTTP reset endpoint.

Do not retain the initial password in password managers, scripts, or deployment notes.

Next: [Connect Your First Node](connect-node.md).
