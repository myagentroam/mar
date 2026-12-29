---
title: MAR Mini Apps
lastUpdated: 2026-12-29
---

# MAR Mini Apps

Open **MAR Mini Apps** in the desktop activity rail or mobile top bar. Choose a published, enabled app. Apps with a widget open in the workbench. If it has a standalone page, use the arrow beside the title to open the full app. If an app is missing, check its release and enabled status, then ask your organization manager to check access for you or your organization.

When you reopen a widget in the same tab, you can usually pick up where you left off. The workbench keeps up to three recently used widgets open. A widget may reload after a page refresh, an app update, or a long period of inactivity. Save important changes as you go.

On desktop, drag the top-right or bottom-right corner to resize a widget. You can also press Tab to focus **Resize widget** in the title bar, then use the arrow keys. Your browser remembers the size for that app.

Next to the search field, select **… → Enter edit mode**. Use **…** at the top right of the icon to pin or unpin the app, open it separately, change its settings, or view app details. Drag the pin at the top left to reorder apps, or choose **Move pin up** or **Move pin down** from the menu. Pinning and reordering take effect immediately. To open apps normally again, select **… → Exit edit mode** beside the search field. If your browser supports context menus, you can also right-click an app in the launcher without entering edit mode.

Pinned apps appear first. The desktop rail shows only the first five pins and supports drag and drop. On mobile, pinned apps appear after **MAR Mini Apps** in the top bar. If they don’t all fit, tap **…** at the end to see the full list. Unpinning an app does not disable it.

Open **Settings → My apps**, find the app or extension, and select its switch. Sorting by name or owner does not reorder your pinned apps. **App** controls the standalone page and widget together for your account. Disabled items stay in the list so you can turn them back on.

When the versions differ, **My apps** shows the published version under **App** and the version selected in this browser under **Current extension**.

In **My apps**, click a row or focus its name and press Enter to open **App details**. Review the published description, change the switches or select **Settings**. If the app is enabled and has a standalone page, select **Open separately** to open it in a new tab.

Personal apps are enabled by default when published. Organization managers can change **Enabled by default** under **App details → Organization defaults**. For example, import Notes, leave it enabled by default, publish it, and grant access to the target organization so it appears in their launchers. Your choice overrides the organization default and survives updates. In **My apps**, open the row and select **Restore default** in **App details** to follow the organization setting again.

## Enable an extension {#extensions}

An extension runs in your signed-in workbench. It can read content, call APIs as you and send data elsewhere. Check the source before previewing or enabling. In **Settings → My apps**, turn on **Extension** and confirm. This affects only this account in the current browser, including its other tabs. The **App** and **Extension** switches work independently. If loading fails, select **Retry**. You can’t open or pin an extension-only package as an app. Sharing, installation and opening a full page require a standalone entry.

Use **Preview extension** on the Chat card to try a draft you can manage in this tab. Exit at the top right to return to the published version if enabled. Exiting does not undo actions. If the workbench is unusable, open `/console?extensions=off` and turn off the extension in My apps.

The launcher opens on **Apps**. Switch to **Extensions** to find extensions enabled in this browser. Switching sections clears the search and exits edit mode. Select an extension icon to open its settings.

Select **… → Enter edit mode** beside the search field, then **…** on an extension icon to change settings, view extension details, or apply an available update. You can also right-click the icon. To disable or re-enable an extension, go to **Settings → My apps**.

Outside edit mode, when an update is available, a badge at the top right of the icon shows the new version. Check the source and version, then select the badge and confirm. You can also update from **My apps**. Canceling or a failed activation keeps the previous selection. If it is no longer available, update or turn off the extension. Withdrawal or loss of access stops it. Standalone pages and widgets still open the latest published version.

A red exclamation mark above **MAR Bot** means you have unread notifications. The blue number shows how many tasks are running. Select the exclamation mark or the robot to see the unread count and notification list. Opening the list does not mark them as read. Select an item to open its destination. Press Esc or click outside to close the list. Disabling speech bubbles hides both indicators. The robot still opens unread notifications, or shows usage when none remain.

**Today** starts at midnight in your browser’s time zone. **7 days** covers the past 168 hours. The usage overview refreshes at most once every 10 minutes within a day. At midnight, the waiting period resets and the panel refreshes automatically if it’s open and visible.

## Create and update an app

**Preview only code you trust.** Previews use your real data, configured keys, and linked chat. Discarding a draft does not undo writes or requests.

Apps created in chat are personal. The Agent publishes a personal app only when you explicitly ask. Organization managers can ask the Agent to edit and preview an existing organization draft, but must publish it and manage access manually under **Admin → MAR Mini Apps**. Chat data commands access only your own records.

For a one-off tool, use the draft on the card without publishing. To keep working on it, tell the Agent which app to edit, even in a different chat. If someone else changed the draft, review and merge both sets of changes first.

1. In a supported chat, ask the Agent to create an app. When the reply ends, select **Preview** or **Preview widget** on the card below it. Selecting the app name opens the same preview. For an extension-only app, select **Preview extension** and confirm. For apps with a standalone page, select **Open independently** to preview that snapshot in a new tab. If the Agent updates the same app several times in one turn, only the last delivery appears. The preview shows its own name and icon without changing the installed app. Alternatively, select **Import ZIP** under **Admin → MAR Mini Apps**. Imports default to **Personal**. If you manage organizations, use **Ownership** to select one. Select the arrow to browse suborganizations or the name to confirm your choice. Choose the archive, then select **Import ZIP**. If the result is uncertain, retry in the same dialog instead of creating another app. Put the entry file at the archive root, not inside another folder.
2. Open **Settings** and enter the required values. If you see **No setup needed for this app**, close the dialog. Only apps that declare chat access offer a chat selector. Linking a chat lets the app send requests with that chat’s existing permissions without asking each time. Keep API keys out of source files and messages.
3. Anyone with the standalone address can see the published name and icon. Keep sensitive information out of both. Preview the app, then select **Publish**. Only you can use your personal apps. Without grants, only managers can use an organization app. Publishing, updating, and unpublishing preserve existing grants.
4. For an organization app, select **Grant access** in the row or app details. Choose a user or organization and confirm. **An organization grant includes all its suborganizations. Selecting the root organization gives everyone in the enterprise access.** You can grant access before publishing. Recipients can find the release in **Settings → My apps**. A grant does not give them management or source download rights.

On upgrade, apps previously published to **Organization members** become available to the owning organization and all its suborganizations. To narrow access, review and revoke the grant under **Grant access**, then grant access to specific users or organizations as needed. Revoking one grant does not cancel other direct or inherited grants.

Losing your last access right clears your share links, linked chat, and personal keys. Regain access within 30 days to recover retained data and non-sensitive preferences. You must re-enter keys, link the chat again, and create new links.

Under **Admin → MAR Mini Apps**, click the row or focus the app name and press Enter to open **App details**. On narrow screens, swipe horizontally within the table to see more columns and actions. Managers can preview drafts even before publication or with personal access turned off.

Select **Download ZIP** in the app details or the overwrite prompt to back up the current draft. Open **Sessions & notifications → Notifications** to check progress, cancel, or retry. After the transfer finishes, check the downloads list in your browser or desktop app to make sure `mini-app.zip` was saved before you overwrite the draft.

If you have unpublished changes, download the draft first or choose **Save as new app** to keep it. Before handing off a personal draft, check the code and assets for secrets or other private content.

- If you manage the target organization, open the personal app’s details, select **Copy to organization**, and choose the organization.
- Otherwise, the organization manager cannot read your personal draft. You can download the draft ZIP and, if it is safe to share, give it to the manager to import into the organization.

Both options preserve your original. Configure and publish the organization copy separately. It does not inherit your data, shares, or linked chat.

To update an existing app, select **Update ZIP** from that app’s details instead of importing a new one. Download any draft changes you need first: the update replaces the entire draft. Select **Publish update** in the details without unpublishing first. New visits and existing share links open the new release. If a conflict occurs, close the dialog, refresh, and check the latest version before retrying.

- **Pause your access**: Disable **App** in the **My apps** list. This hides the app from your launcher and pauses your links without changing other members’ own access. Turning it back on restores unexpired links that have not been revoked.
- **Take the app offline for everyone**: Select **Unpublish** in the app row and confirm. Live access ends and all share links are permanently revoked. The draft, settings and data remain. Create new links after republishing.
- **Delete the app**: This permanently removes its data, including data for every member of an organization app. If you no longer need it, select **Delete** in the app row, check the app name and confirm.

For code examples, see [Develop a MAR Mini App](mini-app-development.md).

## Install on a device

Open the published app in its own tab and choose **Install** or **Add to Home Screen** from the browser menu. If neither option is available, you can still use the app in your browser. The shortcut uses the published name and icon, with defaults for a missing name or unusable icon. Updates do not require reinstallation. Your browser determines when the icon refreshes. Uninstalling does not delete app data.

## Share a link

**Visitors use your permissions through this app.** They can read and change your app data, retrieve API keys available to the app, invoke the linked chat, and view receipts. External actions and charges depend on the permissions of those keys and that chat. Visitors cannot manage your account. Share only with people you trust.

Choose **Share** under **My apps**, set the validity period, create a link, and copy it. Send the six-digit passcode separately. If you choose **Public link (no passcode)**, anyone who receives the link can open it, even if someone forwarded it. Both modes grant the same app permissions. Organization managers must allow external sharing first.

If the app is disabled, go to **My apps** and select **Existing links** for that app. You do not need to enable it again.

Under **Existing links**, select **Revoke** and confirm to end access. Turning off external sharing in the organization defaults and confirming the change revokes all members’ links for this app. This cannot retrieve information already read or cancel accepted tasks. If a link fails, check the passcode, expiration, revocation, and whether the app is enabled. After repeated failures, wait 10 minutes before trying again.

## Notes

**Upgrading permanently deletes the old built-in notes. They are not migrated.** Copy anything you need before upgrading. Notes is now an optional MAR Mini App. Import and publish the Notes ZIP or use your organization’s release.

Type in the quick note or select `+` to create a note. Select a regular note and open **…** next to **New note** to rename or delete it. If you have multiple regular notes, you can also move the selected note left or right. Wait for sync before switching devices. Keep the original tab open if changes are pending and retry after reconnecting. If edits conflict, compare the remote version and save a copy to keep both. Discarding local edits loses unsynced changes.
