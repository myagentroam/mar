---
title: View a Node Remote Desktop
lastUpdated: 2026-12-29
---

# View a Node Remote Desktop

Remote Desktop lets you view—and, after explicitly enabling control, operate—the current interactive desktop on an authorized Node. You do not need to select a Workspace. It does not create an operating-system login, transfer files, or elevate privileges.

The bundled Linux x64 backend is built on Debian 12 and requires compatible system libraries and an existing accessible X11 desktop. Other platforms depend on an available managed backend.

Availability depends on whether the Node can access a graphical desktop through its managed backend. Remote Desktop is separate from Computer Use; simultaneous input from either feature or a local user can interfere.

Display capabilities depend on the platform backend. macOS can share one selected display at a time, but does not combine displays into a single desktop. Display switching is available only when the Node reports selectable displays. Reconnect after changing display settings on Windows or macOS.

Choose Low, Medium, or High picture quality; Medium is the default. Quality uses the VNC backend's native encoding settings and does not change the Node's display resolution. The effect depends on the backend and encoding.

## Prerequisites

- Your account can use the target Node. Permission to manage the Node or use one of its Workspaces does not by itself grant desktop use.
- The Node is online and reports Remote Desktop as available, with an accessible interactive desktop and the required operating-system permissions. Linux supports an existing X11 desktop only, not Wayland.
- Your browser can reach Server. A direct connection or Server relay may carry the desktop; both require Server authorization.

## Steps

1. In **Work**, choose **Remote Desktop** from the Node action menu. It opens in a new browser tab without changing the active Workspace or reusing the original tab's connection.
2. The native primary display opens in view-only mode. When the Node reports selectable displays, use the display selector to choose a display; the picture is the Node's real desktop. On macOS, switching displays waits for the old attachment to finish cleanup, then connects to the selected display in View mode. Request control again if needed. A new page that connects to the same Node replaces its previous remote desktop connection, including connections from other accounts. The old page shows that it was replaced and does not reconnect automatically.
3. The desktop starts in view-only mode. Select **Control desktop** to send input, or **View only** to stop input from this tab without interrupting the picture. Local users and other programs on the Node may still control the same desktop.
4. In control mode, select **Send clipboard text** and grant browser permission when prompted. This explicit action reads local clipboard text and sends it to the remote desktop. Paste it in the remote application. Clipboard contents are never synchronized automatically, and view-only mode cannot send them.
5. Losing window focus returns this tab to view-only mode while keeping the picture connected. Hiding the tab ends its active picture in either mode. Reconnect explicitly after returning. Closing or disconnecting this tab cleans up only its own connection; it does not revoke credentials or affect desktop connections to other Nodes or Agent work. Losing Node access ends the affected desktop connections when authorization is rechecked.

The bar below the picture shows the connection path (Direct or Server relay), round-trip latency, frame rate, and receive/send rates. Even with a direct connection, latency measures the heartbeat round trip between your browser and the server, not the time it takes to display a frame. Unmeasured values show “-”; FPS can be 0 on a static desktop.

## Send shortcuts and text

Select **Control desktop**, focus the target window on the remote desktop, then open **Special keys**. Use this panel if a shortcut affects your own computer instead of the remote one.

- Select a preset to send it immediately. To switch applications, select **Alt+Tab** on Windows or Linux, or **⌘+Tab** on macOS. Presets follow the remote system. The result depends on its keyboard settings.
- For other keys, open **Custom shortcut**, select any modifiers and a main key, then check the combination on the send button before selecting it. Sending clears the modifiers; collapsing the section discards the draft. Check the remote window before repeating an action. Windows may ignore **Ctrl+Alt+Delete**.
- To type text, compose it locally and select **Send text**. Enter and Backspace are separate buttons. These actions do not use the selected modifiers. Unsent text clears when you stop controlling the desktop or hide the page.

## Keyboard passthrough in MAR Desktop

While controlling the desktop, select **Keyboard passthrough** to focus the picture and send Alt to the remote desktop instead of opening the local app menu. If available, **Full-screen passthrough** also requests full screen and keyboard lock. Windows can still handle shortcuts such as **Alt+Tab** and **Win+R** locally. Use **Special keys** for these shortcuts or if passthrough is unavailable.

Select **Stop passthrough** or press **Ctrl+Alt+Shift** to exit. Leaving full screen, moving focus away from the picture, or stopping control also ends passthrough. If you switch windows, select **Control desktop** again before enabling passthrough.

## Troubleshooting

- **Action unavailable:** Check that the Node is online, your account can use it, and it reports desktop availability. On Linux, check the X11 session and required system libraries. Do not expose a public VNC port to bypass authorization.
- **Connection failed:** The page shows the specific reason, error code, and available request IDs for checking Server/Node logs. A replaced connection means a new desktop connection reached the same Node; reconnect manually only when you want to take over again. If cleanup is unknown, reload when prompted before retrying.
- **Locked or invalid session:** Restore a valid interactive session on the target system before reconnecting. Do not disable operating-system security controls to bypass the restriction.
