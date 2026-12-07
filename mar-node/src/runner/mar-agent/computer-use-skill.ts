import { NODE_COMPUTER_TOOL_NAME, NODE_COMPUTER_WAIT_TOOL_NAME } from '../../mcp/naming.js';
import type { HostSkill } from '@myagentroam/agent/host';

export const computerUseHostSkill: HostSkill = {
  name: 'computer-use',
  description: `Optional reference for ${NODE_COMPUTER_TOOL_NAME}: advanced Cua APIs, snapshot scope, and desktop lease behavior.`,
  requiredTools: [NODE_COMPUTER_TOOL_NAME, NODE_COMPUTER_WAIT_TOOL_NAME],
  load: async () => computerUseSkill()
};

export function computerUseSkill(): string {
  return `## Advanced desktop operations

### Additional Cua APIs
- The app also exposes \`doubleClick\`, \`rightClick\`, \`scroll\`, \`setValue\`, \`drag\`, \`query\`, \`verify\`, \`zoom\`, \`window\`, \`where\` and \`waitFor\`. \`await cua.listApps()\` lists apps, \`await cua.launch(...)\` launches one, and \`await cua.sleep(ms)\` waits inside the script.
- Use \`await cua.call(name, args)\` for Driver tools such as \`get_cursor_position\`, \`get_screen_size\` and \`move_cursor\`. Use \`scope: 'desktop'\` with \`move_cursor\` to move the physical pointer.

### Window state
- The Driver requires a capture of the target window before accepting a window-coordinate click in that session. A Submit, Save or Close may replace the window; the window list can show that transition without reading a window that no longer exists.
- For accessibility state without an image, use \`await app.getState({include_screenshot: false})\`. A control's \`element_token\` can be passed to \`app.click(token, {delivery_mode: 'background'})\` where supported. Some background routes require accessibility. A newer snapshot of that window invalidates the old token.

### Desktop lease
- The desktop lease coordinates MAR callers, not human input. Other input may interfere with a task on the same desktop, including one that is still stopping.
- A Driver session can stay warm across Runs in the same MAR Session. Driver-owned capture state is distinct from JavaScript globals.`;
}
