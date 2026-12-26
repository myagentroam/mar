import { NODE_COMPUTER_TOOL_NAME, NODE_COMPUTER_WAIT_TOOL_NAME } from '../../mcp/naming.js';
import type { HostSkill } from '@myagentroam/agent/host';

export const computerUseHostSkill: HostSkill = {
  name: 'computer-use',
  description: `Read before using ${NODE_COMPUTER_TOOL_NAME}. Covers screenshots, desktop and window input, capture coordinates, and native Cua APIs.`,
  requiredTools: [NODE_COMPUTER_TOOL_NAME, NODE_COMPUTER_WAIT_TOOL_NAME],
  load: async () => computerUseSkill()
};

export function computerUseSkill(): string {
  // Document the managed Driver's native script surface, not SDK wrappers.
  return `## Computer Use

Signatures show the resolved value after \`await\` (\`app.where()\` is synchronous). An **action receipt** is native JSON with fields such as \`effect\`, \`route\`, \`delivery\` and \`summary\`, not a boolean. Fields and supported options vary by platform.

### Screenshots and desktop input
- \`mar.screenshot()\` → primary-display capture metadata such as \`{screenshot_width, screenshot_height, scale_factor?, capture_id?, mar_capture_id?}\`, not image bytes.
- \`mar.save(capture)\` → temporary file path on the target Node for an image captured by this script. Pass the returned capture object, including a window state with a screenshot. The file is available while the current Computer Use binding is open, normally until the Run ends.
- \`mar.display(capture)\` → \`null\`; selects an image captured by this script for the tool result, up to four.
- \`cua.call('click', {scope: 'desktop', x, y, button?, count?, modifier?})\` → action receipt. Use primary-display screenshot pixels. This is foreground input at the screen point, not a window-targeted click. On macOS, clicking a non-frontmost app this way requires explicit \`delivery_mode: 'foreground'\`.

Captured images are saved automatically. If none are selected with \`mar.display\`, the last four captures are attached. A successful script without a capture gets a primary-display screenshot.

### Script errors
An awaited Driver failure can throw \`CuaError\` with \`op\`, \`code\` and \`message\`. Without a structured code, a Driver failure can surface as \`tool_error\`. Do not infer a specific code from the message.

An exception that escapes the script stops it. Captures already made remain available, but no automatic screenshot is added on failure. Catching an error does not undo an action or confirm its effect. To observe after a failed action in the same script, catch that call, preserve the error in the return value or console, and capture the resulting state without repeating the action. If the exception escaped, use a new observation-only script when needed. A script deadline or an outer tool failure cannot be recovered inside the script.

### App and window discovery
- \`cua.listApps()\` → app rows such as \`{name, pid?, running, bundle_id?, launch_path?}\`.
- \`cua.listWindows({pid?, on_screen_only?} = {})\` → window rows \`{pid, window_id, title, app_name, bounds: {x, y, width, height}, ...}\`; \`pid\` may be null.
- \`cua.getApp(nameOrBundleId | {pid?, windowId?, app?, title?})\` → native App with \`pid\`, \`windowId\`, \`name\` and \`title\`; use \`{pid, windowId}\` to target one window reliably. Without a window ID or title, window reads resolve the app's frontmost window and selector searches can look across its windows.
- \`cua.launch(nameOrBundleId | {name?, bundle_id?, launch_path?, path?, aumid?}, {urls?, additional_arguments?} = {})\` → App if the launch returns a PID and its window resolves, or raw launch metadata if no PID is returned. A reported PID with no resolvable window throws. \`path\` and \`aumid\` are Windows-only; use platform-supported identifiers.
- \`cua.sleep(ms)\` → \`null\` after the given nonnegative milliseconds, within the script deadline.
- \`app.window()\` → \`{pid, window_id, app, title}\` for the window the App currently resolves to.
- \`app.where()\` → \`{pid, window_id?}\`; includes \`window_id\` only for a pinned App.

### Window state and selectors
- \`app.getState({include_screenshot?, include_accessibility_tree?, tree_format?, since?, full_output?} = {})\` → \`{pid, window_id, snapshot_id?, tree_markdown?, elements?, tree_diff?, screenshot_width?, screenshot_height?, mar_capture_id?}\`; image bytes are not a JS value. For a visual-only read, use \`app.getState({include_screenshot: true, include_accessibility_tree: false})\`. Set \`include_screenshot: false\` for a tree-only read; \`tree_format\` is \`'markdown'\`, \`'elements'\` or \`'both'\`; \`since\` takes a snapshot ID or \`'latest'\`.
- \`app.query({role?, name?, text?} = {})\` → up to 50 matching rows with \`window: {window_id, title}\` and fields such as \`role\`, \`label\` and \`value\`; \`text\` searches display-only rows, not actionable elements. Only rows with \`element_token\` are actionable by token.
- \`app.waitFor({role?, name?, text?, nth?}, {gone?, value?, value_contains?, enabled?, selected?, timeout_ms?} = {})\` → \`{ok: true, observed, waited_ms}\` when the condition holds; throws otherwise. \`observed\` is a string or null. Supply at least one of \`role\`, \`name\` or \`text\`; \`nth\` selects a zero-based match for value, enabled or selected checks, which cannot be combined with \`gone: true\`.
- \`app.verify(predicate | predicates, {timeout_ms?, stable_samples?, include_screenshot?} = {})\` → \`{status, stable, elapsed_ms, samples, predicates}\`; \`status\` is \`'satisfied'\`, \`'unsatisfied'\` or \`'unknown'\`. Example predicate: \`{element: {selector: {role: 'button', label_contains: 'Save'}, exists: true}}\`.
- \`app.getState({include_screenshot: true, screenshot_format: 'jpeg', max_image_dimension: 128})\` → window state plus a JPEG attachment on macOS only. On Linux and Windows omit \`screenshot_format\` for PNG. The size cap applies to the longer edge; use the returned screenshot dimensions.

### Window input
\`on\` is a point \`[x, y]\` or \`{x, y}\` in the window screenshot, an \`element_token\` string, a row number from this App's last snapshot, or a selector \`{role?, name?, nth?}\`. Supported targets and delivery options depend on the action and OS. Pass \`undefined\` for an omitted target when passing a third argument.
- \`app.click(on, {button?, count?, modifier?, coordinate_space?} = {})\` → action receipt; \`button\` is \`'left'\`, \`'right'\` or \`'middle'\`; \`count\` is the number of clicks.
- \`app.doubleClick(on, options = {})\` → action receipt for a double click.
- \`app.rightClick(on, options = {})\` → action receipt for a right click.
- \`app.typeText(text, on?, options = {})\` → action receipt; \`text\` is a string and \`on\` may be omitted for the focused target.
- \`app.pressKey(key, on?, {modifiers?} = {})\` → action receipt; \`key\` is a name such as \`'return'\` and \`modifiers\` is a string array.
- \`app.hotkey(keys, on?, options = {})\` → action receipt; \`keys\` is a string array or a \`'ctrl+s'\`-style chord.
- \`app.scroll(on, direction = 'down', amount?, {by?} = {})\` → action receipt; direction is \`'up'\`, \`'down'\`, \`'left'\` or \`'right'\`; \`amount\` is the number of steps, and \`by\` is \`'line'\` or \`'page'\` where supported.
- \`app.setValue(on, value, options = {})\` → action receipt; sets a supported control's value from a string.
- \`app.drag([fromX, fromY], [toX, toY], {duration_ms?, steps?, button?} = {})\` → action receipt; both points use the window screenshot coordinates.

Where supported, input options accept \`delivery_mode\`: omit it for Cua's background-preferred default; \`'background'\` rules out escalation even if the operator enabled it, and \`'foreground'\` explicitly uses foreground input.

The Driver requires a capture of the target window before accepting a window-coordinate click. Pin \`cua.getApp({pid, windowId})\` to the window you captured, then use a point from that window's screenshot, e.g. \`app.click({x, y})\`. Do not use coordinates from a desktop screenshot or from another window, even within the same app. If a dialog has its own window ID, target and capture that window. Refresh the screenshot if the frame is no longer valid or the layout changes. If the screenshot was resized after capture, pass \`coordinate_space: {width, height}\` with the dimensions of the image you used.

Some background routes require accessibility. Rebuilding the accessibility snapshot of the same window invalidates the old element token; a screenshot-only read does not rebuild it. If an action replaces or closes a window, the window list can show that transition without reading the old window.

### Driver tools without a dedicated script method
- \`cua.call(name, args = {})\` → the named, script-allowed Driver tool's native result; \`args\` is a JSON object.
- \`cua.call('get_desktop_state', {metadata_only: 'pointer'})\` → desktop pointer \`{x, y, source?}\`.
- \`cua.call('get_desktop_state', {metadata_only: 'display'})\` → desktop size \`{width, height, scale_factor?}\`.
- \`cua.call('click', {scope: 'desktop', button: 'none', x, y})\` → action receipt for moving the physical pointer without pressing a button. Use primary-display screenshot coordinates; omit \`count\` and \`capture_id\`.

\`cua.computer.target\` is the platform string, not a function.

### Desktop lease
- The desktop lease lasts for one Computer Use task, including while it is stopping. Other MAR Computer Use tasks can run between scripts; human input is not covered by the lease.
- A Driver session can stay warm across Runs in the same MAR Session. Driver-owned capture state is distinct from JavaScript globals.`;
}
