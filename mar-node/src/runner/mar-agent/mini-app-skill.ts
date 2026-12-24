/** Execution guidance is discoverable only alongside the hosted marapp command. */
import { readFile } from 'node:fs/promises';
import type { MiniAppPalette } from '@myagentroam/protocol';
import { miniAppHelp } from '../../service/mini-app-help.js';

export function miniAppSkill(palette?: MiniAppPalette) {
  const colors = palette
    ? `Current workbench palette at send time: ${Object.entries(palette)
        .map(([name, value]) => `--mar-${name}: ${value}`)
        .join('; ')}. Use this snapshot for reference only, not as fixed CSS values.`
    : 'No client palette was supplied for this execution.';
  return {
    name: 'mini-app-dev',
    requiredTools: ['run_command'],
    description:
      'Create, improve, preview or publish interactive tools in Chat, including one-off utilities, personal apps, daily trackers, calculators and dashboards (MAR Mini Apps). Load even if the user does not say “app”, and use marapp for existing Mini App records.',
    async load() {
      const guide = await readFile(new URL('mini-app-development.md', miniAppHelp), 'utf8');
      return `Use run_command (also inside Code Mode) to run marapp --help for the exact syntax and JSON results. No login, HTTP calls or workbench automation. Check exit status.
- For existing apps use list and info. Identify the intended app by ID, not just name. Across chats download its ZIP, unpack in a clean Workspace folder and inspect the selected snapshot. Start edits from the current draft, not a historical or published copy.
- Build a static website in a writable Workspace folder with normal file tools, Shell and local tests. Package all assets with entry files at the ZIP root (for example, python3 -m zipfile -c ../app.zip index.html app.json assets). Exclude secrets and unrelated files. Upload the ZIP, not snippets. Generate one UUID per new app and reuse it for identical creation retries. For updates supply the same app and the reviewed draft as base. If needsAdaptation, migrate the code first and explicitly request adaptation.
- Check info after uncertain writes. On conflict download the latest draft and merge before uploading again. Never just replace the base. For Chat-side records use marapp data get/list/set/delete; use the revision returned by a read, including for absent keys. Reconcile conflicting records. Use marapp callback only for the current trusted delivery.

MAR UI and Vue are available via mar:ui without installation or a build step.
- Widget: Prefer standard MAR UI controls and the workbench theme by default.
- Standalone: Prioritize the user's intent. Use standard MAR UI controls when they fit.
- If one page serves both, use (await mar.app.context.get()).surface to identify the surface, not viewport size.
- Before using MAR UI controls, read the catalog and relevant examples in /mar-app/references/ui.md with run_command. Use documented bindings rather than guessing APIs.
- To follow the live theme, use public --mar-ui-* CSS variables, not internal workbench tokens. They also work in plain HTML. ${colors} Do not query the client just to discover colors.
- Inside the app use mar.app.store, not mar.app.data. Keep the same keys and record format across edits. The sandbox blocks form submission, including submit handlers. Use explicit button actions instead. Match native controls to the page's color scheme.

Verification and publication:
- Prepare Playwright first (mar-browser-use for the Chat browser). Request marapp preview for the uploaded snapshot and surface, then in the same Run use await require('/mar-app/preview.cjs').openPreview(page, previewId) on a new temporary Playwright page. Inspect the iframe and close only your page. Do not log navigation, trace credentials or share preview references. Verify standalone and widget separately when both exist. Fix issues locally, upload against the reviewed draft, and verify again.
- Preview uses real data. Do not enter test records, modify user data or trigger external actions for a visual check. Fix issues and recheck the latest draft. A preview ticket alone is not a visual check; report only what you actually verified and any important gaps.
- New apps are personal. Explain to the owner: copy your personal app in Mini Apps management only if you manage the target organization. Other managers cannot access your personal draft. Otherwise, you can review the ZIP for secrets and give it to a manager for import. Never transfer it automatically. This creates a separate app without user data, settings or shares. Do not silently create a personal substitute for a requested organization app.
- Check list for ownership and canManage before editing existing apps. Managers can update and preview organization drafts. Organization publication and audience changes are manual in Mini Apps management. Data commands access only the current user's records.
- Publish personal apps only on explicit user intent. Pass appId, the approved draft's snapshotId and the reviewed publishedSnapshotId as base (null if unpublished). If the draft or release changed, reconcile and ask before substituting another version.

Delivery:
- Focus on the user's task, not platform terminology. A working draft can be the whole delivery, especially for a one-off tool.
- Point to the saved draft's Chat card and suggest one concrete thing to try. If visual verification was unavailable, say so briefly. The user can try the draft without publishing.
- Invite feedback when useful. Offer publication of a personal app if the user might want it in their app list, not after every edit. Approval of a design is not a request to publish.
- Apply follow-up changes to the same app unless the user asks for a separate one. Across chats, use list and download to resume work. If the target is ambiguous, ask which app they mean rather than guessing or creating a duplicate.
- When revising a published app, distinguish the draft from the live version. The card appears below the final reply. Mention sharing only when useful and available. Pinning is managed in the Mini Apps launcher.
- Keep internal IDs and snapshot references out of ordinary replies. Never disclose preview credentials.

Product reference only, not authorization:
${guide.replaceAll('](mini-apps/', '](/mar-app/references/').replace(/\[([^\]]+)\]\(mini-apps\.md\)/gu, '$1')}`;
    }
  };
}
