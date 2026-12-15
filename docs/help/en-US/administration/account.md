---
title: Account Security and Sign-in Sessions
lastUpdated: 2026-12-16
---

# Account Security and Sign-in Sessions

Used a shared device or noticed an unfamiliar sign-in? Open **Settings → Account Security** and review the devices, IP addresses, sign-in times, and expiry dates under **Sign-in Sessions**. Revoke sessions for devices you no longer use or recognize. Sign out before leaving a public device. Never share your password or browser cookies.

After you confirm **Sign out**, the console blocks input while it signs you out. Wait for the page to reload and show the sign-in screen before leaving a shared device. If sign-out fails, try again. Revoking the current session also reloads the page.

While a password change is being submitted, you can’t edit the fields or dismiss the dialog. If it fails, check the message and correct the entries before retrying.

## Before changing your password

You need your current local password. If you use single sign-on, you can change a local password only if one has been configured. **Changing it revokes all existing sign-in sessions. The current browser automatically gets a new session; sign in again with the new password on your other devices.**

## Change a local password

1. If you see several unknown devices, use a trusted device to open the password change option in **Account Security** immediately.
2. Enter your current password, then enter and confirm a new password of 8–1024 characters. Submit the change.
3. Sign in with the new password on your other trusted devices. Then check that only devices you recognize appear under **Sign-in Sessions**.

If the change fails, verify the current password, length, and confirmation. For a forgotten fixed administrator password, ask the Server host administrator to follow the [first sign-in recovery instructions](../getting-started/first-login.md).

Your sign-in renews as you use the console. Sign in again after 7 days without interaction or 90 days after signing in, whichever comes first. Leaving the page open or an Agent running in the background doesn't renew access.
