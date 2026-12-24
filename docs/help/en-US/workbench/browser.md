---
title: Use the Workspace Browser
lastUpdated: 2026-12-24
---

# Use the Workspace Browser

In **Work**, open the side pane and select **+ → Browser**. Pages run in Chromium on the Node hosting the Workspace, not on your device. Browser profiles are separate by account and Workspace. Multiple connected windows using the same account and Workspace share the same pages and tabs.

## Let MAR Agent use the browser

**Browser Use** is on by default under **Settings → Browser**. It lets MAR Agent use this Workspace’s shared browser, including your open pages and sign-ins. If a task needs you to sign in, do so in the MAR browser, then ask the Agent to continue. You can use the page at the same time. A brief indicator shows Agent activity without blocking your input.

Turning Browser Use off disconnects the Agent from the shared browser without closing your tabs.

In **Work** and [**Chat**](hosted-conversations.md#chat-browser), MAR Agent can test pages in a separate browser with Browser Use on or off, provided Chromium is available on the Node and network policy allows it. These tests do not reuse your shared sign-ins. The Node provides the `mar-browser-use` skill, the `playwright-cli` command and the Playwright SDK. No extra skill installation is needed. To test a signed-in page, enable sharing and tell the Agent which tab to use.

When the Agent shows you a page, the browser opens in the active Session. If you missed it, select **+ → Browser**. Enter passwords and verification codes only on the website, never in chat.

## Switch between desktop and mobile sites {#site-mode}

The page may reload, so save unfinished work first. In the browser toolbar, select **… → Desktop site → Mobile site**, then **Switch**. To switch back, choose **… → Mobile site → Desktop site**. This changes the website view, not your workbench layout. Not every site provides a mobile layout.

To avoid duplicate submissions, the browser won’t automatically reload a page returned directly by a POST form. If the layout hasn’t changed, use the site’s navigation to revisit the page instead of submitting the form again.

Desktop is the default. Switching affects all sites and tabs in this browser, including new tabs opened by an Agent. Only the current page may reload automatically. Each browser profile remembers its own choice. Temporary browsers forget it when closed.

You can also switch on a blank tab or an error page such as “Too many redirects.” After switching, reopen the original address in the address bar. If the option is missing, wait for navigation to finish and check that the Node supports browser mode switching.

## Listen to or mute a tab

On supported Nodes, the browser in **Work** and **Chat** shows a speaker on each tab playing sound, including background tabs. Select the speaker to mute that tab without switching to it. Select it again to unmute. If your device browser blocks autoplay, select the crossed-out speaker to start listening.

Muting stops audio transmission for that tab to this workbench window only. It doesn't pause the page or mute other connected windows. Playback stops when you disconnect and resumes at the current position when you reconnect. Only webpage audio is streamed. Your microphone isn't used.

If you see video but no speaker on the tab, check that the player on the page is not muted and its volume is above zero. If other pages are silent too, make sure your browser allows the workbench to use WebAssembly and play sound. You can still view and control pages without audio.

## Bookmark a page

Each remote browser in Work and Chat has its own bookmarks bar. Sign in with the same account and open the same workspace or chat on another device to see the same bookmarks. Different workspaces, chats, and accounts have separate bookmarks.

The node keeps your bookmarks even if you close the browser, clear the cache or history, or other browser data expires. Unregistering a workspace or permanently deleting a chat also deletes its bookmarks.

Open a page and select the outlined star in the address bar. The star fills in and the page appears on the bookmarks bar below. Select its title to open it in the current tab. To remove a bookmark, select the filled star on that page or the **×** next to the bookmark. Check the title, then select **Delete**.

## Browse pages

Closing the last page tab also closes the Browser tab in this side pane. It does not shut down the shared Chromium instance.

Press **Ctrl+F** (**⌘F** on macOS) inside the browser, or choose **More → Find in page**. Matches are highlighted and counted. Press **Enter** or **Shift+Enter** to cycle through them, or **Esc** to close. Find searches visible text on the remote page, including text rendered in open shadow DOM, not the local workbench.

- Enter an HTTP(S) address in the address bar or the centered field on a **Blank** tab and press Enter to navigate the current tab. With no scheme, normal hosts default to HTTPS; `localhost` and `127.0.0.1` default to HTTP.
- As you type, matching titles and URLs appear from the current Node browser’s history. Click a suggestion or select it with the arrow keys and press Enter to open it in the current tab. Press Esc to dismiss suggestions. MAR does not keep a separate history or read your device browser’s history.
- On supported Nodes, use **More → Reopen closed tab** to load the previous address, not the previous page state. In **More → Zoom**, use **−** and **+** to adjust the current remote tab, or click the percentage to return to 100%. This does not zoom the workbench.
- If the stream disconnects or a page change produces no picture, the workbench automatically tries to reconnect at most once per interruption without replaying input. Select **Reconnect** to return to a running browser. If you get a new blank page, select **Reopen recent tabs** when available.
- When the previous browser session has ended, select **Reopen recent tabs** to reload the last known complete addresses. Unsaved forms and back/forward history are not restored. Addresses outside the recovery limits are skipped, and a page that fails to open does not block the others. If there are no addresses to restore or the node does not support recovery, select **Open a new browser** to start with a blank page.
- Use the toolbar to go back or forward, reload, or stop loading. Select **+** after the last webpage tab to open a new one. The external-open button opens the current page's actual URL unchanged in your device browser.
- You can open the same Workspace browser on multiple devices or windows with the same account. They share the active page and tabs. On supported Nodes, webpages fit the first connected Browser panel and reflow as it changes size. When that window disconnects, the next connected panel takes over without reloading the page. **More → Close browser** closes the shared instance for everyone.
- Select the screen streaming performance icon in the lower-right corner to choose Auto, Low, Medium, or High and see the active quality, connection, receive bitrate, draw rate, page viewport, and picture size. Auto is the default. Low, Medium, and High cap the quality. The stream never scales above the page viewport. Higher quality prioritizes detail and smooth scrolling. Quality can still drop under network or processing pressure without affecting page layout. A still page may send no new frames; a zero draw rate does not mean the connection has dropped.
- In MAR, `localhost` and `127.0.0.1` refer to **the Node's loopback interface**. Open an address for a service started in the Workspace terminal without registering a port. Opening the same URL externally points to **your device** instead.
- When a site asks for files, select **Choose files** and review the names and sizes. Select **Choose again** to replace the entire selection. Only **Confirm upload** sends the files to the Node for the current page. You can monitor overall progress or select **Cancel** during transfer. Once submission to the page starts, you can no longer cancel. A reading of 100% only means the transfer is complete. Check the page before retrying.
- Site downloads start automatically, show a brief message in the browser, and are stored on the Node first. Select **Save to device** to transfer a completed file to your device. The **Downloads** button to the left of **More** shows the number of active downloads. Open the list to see how much has downloaded and the total size when available, cancel a download, check failed or canceled downloads, or view and save completed files. Deleting a completed download removes the temporary file from the Node. Even while the browser is open, the Node regularly removes downloads that have been finished for 30 days. Older items may be removed sooner to free space or limit the number of records. Closing the browser instance also clears its temporary downloads. Save important files promptly; cleanup does not affect copies already saved to your device.
- Use **Page keyboard mode** in the lower-right corner to send **Tab** and **Shift+Tab** to the remote page. Press **Esc** to return focus to the workbench. On a touchscreen, tap a field and use the same button to open the device keyboard. Tap to click and swipe to scroll. On supported Nodes, press and hold to select a word, or drag sliders and other controls.
- On supported Nodes, **Save to Workspace** copies a completed download directly into the current Workspace. Enter a relative path including the filename. The folder must already exist, and an existing file will not be overwritten. This does not remove the temporary download. If the save could not be confirmed, check whether the destination file is complete before retrying.
- Select text on the remote page and choose **Copy selected text** in the lower-right corner to copy it to your device. To paste plain text, focus a field on the remote page, then choose **Paste plain text** or use your device's paste shortcut.
- On Nodes with context menu support, right-click selected text to copy it, an editable field to paste plain text, or a link to copy its address or open it in a new tab. If the page handles right-click itself, MAR does not show a second menu. To open MAR's menu anyway, select the text or focus the field, then use Shift+right-click, the Menu key, or Shift+F10. If your device browser blocks clipboard access from the menu, use the paste shortcut.

## Reference a page element

On a Node that supports element picking, click the **Reference element** icon in the browser toolbar. While the icon is highlighted, hover over a page element, then left-click its outline to add a reference without triggering a click on the page. You can keep picking elements. To resume browsing, click the icon again or press **Esc** while focused in the browser pane. References already added stay in your draft. Picking is not available by touch.

The reference goes into the current workspace's main session [composer](composer.md), without sending a message. The message keeps a short snapshot of what you picked, even after the page changes or closes. Picking embedded frames or canvas is not supported.

## Choose where links open

Under **Personal settings → Browser**, choose independently where public and local links open. By default, public URLs from conversations and terminals open externally and Node loopback URLs open in MAR. Ctrl-click (⌘-click on macOS) reverses the URL destination. HTML file links in messages open in the side pane; use the same modifier for a separate preview window. Preferences are stored per account in this Console browser; they do not affect the address bar or links inside webpages.

## Sign-in, browsing data, and history

Opening the Browser goes directly to a blank tab or resumes the existing instance. Website sign-ins and site data are saved for your account and Workspace by default. Hiding the pane or closing the Aside tab does not immediately close Chromium. On supported Nodes, a connected browser panel stays open while it is in the foreground, even without input. After you leave the panel or switch away from the Console tab, the browser closes after 15 minutes without browser actions (including Agent actions) or incoming download data. **More → Close browser** ends the instance and closes its Aside tab. The Node removes retained profile directories after 30 days without use.

Each Node runs up to 16 Workspace browser instances at a time. At the limit, only instances with no connected pane or Agent and no ongoing data operation or download can be closed to make room. The Node closes the least recently active eligible instance. If none qualify, a new browser cannot open yet.

Choose **More → Clear browser cache** to open the current browser's clear-data dialog without leaving the page. Check the Workspace and profile before choosing a time range and data categories. Only the cache is selected by default. The browser automatically evicts HTTP disk cache entries based on capacity without deleting cookies or site data. Manually deleting cookies and site data can sign you out of websites. It does not delete Workspace files, downloaded files, your MAR sign-in, or data from your device browser.

Choose **More → Browsing history** to see pages grouped by date. Type a title or URL to search, or choose **Filter by date**. Open a result in a new MAR tab or use its menu to remove it. To delete multiple entries, select rows or choose **Select all on this page**, then choose **Delete selected**. Confirming removes all visits to the selected URLs from this profile.

In **More → Browser settings**, set your account's **Cache cleanup interval** to 1–60 days (default: 30). Your saved setting takes effect the next time you open the Workspace browser. Automatic cleanup affects only the HTTP cache, not website sign-ins, history, or downloads. Use **Work** in the main navigation to return to the workbench.
