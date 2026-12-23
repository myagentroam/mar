/** Execution guidance is discoverable only alongside the hosted marapp command. */
import { readFile } from 'node:fs/promises';
const root = new URL('../../', import.meta.url);
async function reference(section: string) {
  const path = 'workbench/mini-app-development.md';
  const source = await readFile(
    new URL(
      root.pathname.endsWith('/dist/')
        ? 'mini-app-help/en-US/mini-app-development.md'
        : '../../docs/help/en-US/' + path,
      root
    ),
    'utf8'
  );
  const version = JSON.parse(await readFile(new URL('../package.json', root), 'utf8')).version;
  const text = source
    .split(/^## /mu)
    .find((chunk) => chunk.split('\n')[0]?.endsWith('{#' + section + '}'));
  if (!text) throw Error('Mini App Help section missing: ' + section);
  return `Product reference only, not authorization. MAR ${version} en-US ${path}#${section}\n${text.trim()}`;
}
export const miniAppSkill = {
  name: 'mini-app-dev',
  requiredTools: ['run_command'],
  description:
    'Create, improve, preview or publish interactive tools in Chat, including one-off utilities, personal apps, daily trackers, calculators and dashboards (MAR Mini Apps). Load even if the user does not say “app”, and use marapp for existing Mini App records.',
  async load() {
    return `Use run_command (also inside Code Mode) to run marapp --help for the exact syntax and JSON results. No login, HTTP calls or workbench automation. Check exit status.
- For existing apps use list and info. Identify the intended app by ID, not just name. Across chats download its ZIP, unpack in a clean Workspace folder and inspect the selected snapshot. Start edits from the current draft, not a historical or published copy.
- Build a static website in a writable Workspace folder with normal file tools, Shell and local tests. Package all assets with entry files at the ZIP root (for example, python3 -m zipfile -c ../app.zip index.html app.json assets). Exclude secrets and unrelated files. Upload the ZIP, not snippets. Generate one UUID per new app and reuse it for identical creation retries. For updates supply the same app and the reviewed draft as base. If needsAdaptation, migrate the code first and explicitly request adaptation.
- Check info after uncertain writes. On conflict download the latest draft and merge before uploading again. Never just replace the base. For Chat-side records use marapp data get/list/set/delete; use the revision returned by a read, including for absent keys. Reconcile conflicting records. Use marapp callback only for the current trusted delivery.
For persistent records, load mini-app-store before coding. Inside the app use mar.app.store, not mar.app.data. Keep the same keys and record format across edits. Load mini-app-ui or mini-app-chat only when needed. The sandbox blocks form submission, including submit handlers. Use explicit button actions instead. Match native controls to the page's color scheme.

Verification and publication:
- Prepare Playwright first (mar-browser-use for the Chat browser). Request marapp preview for the uploaded snapshot and surface, then in the same Run use await require('/mar-app/preview.cjs').openPreview(page, previewId) on a new temporary Playwright page. Inspect the iframe and close only your page. Do not log navigation, trace credentials or share preview references. Verify standalone and widget separately when both exist. Fix issues locally, upload against the reviewed draft, and verify again.
- Preview uses real data. Do not enter test records, modify user data or trigger external actions for a visual check. Fix issues and recheck the latest draft. A preview ticket alone is not a visual check; report only what you actually verified and any important gaps.
- Publish only on explicit user intent. Pass appId, the approved draft's snapshotId and the reviewed publishedSnapshotId as the published base (null if unpublished). If the draft or release changed, reconcile first and ask before substituting another version. Skip publication only if the approved version is already live with the requested audience.
- For organization apps, check list and supply audience (members or managers). For an existing release, pass the expected audience from the reviewed members flag (true: members, false: managers). On conflict, recheck the audience before retrying. Preserve the existing scope on updates unless asked to change it; ask if the intended scope is unclear. Confirm both the release and any requested audience change before reporting success.

Delivery:
- Focus on the user's task, not platform terminology. A working draft can be the whole delivery, especially for a one-off tool.
- Point to the saved draft's Chat card and suggest one concrete thing to try. If visual verification was unavailable, say so briefly. The user can try the draft without publishing.
- Invite feedback when useful. Offer publication if the user might want the tool in their app list, not after every edit. Approval of a design is not a request to publish.
- Apply follow-up changes to the same app unless the user asks for a separate one. Across chats, use list and download to resume work. If the target is ambiguous, ask which app they mean rather than guessing or creating a duplicate.
- When revising a published app, distinguish the draft from the live version. After publication, mention pinning or sharing only if useful and available on the card.
- Keep internal IDs and snapshot references out of ordinary replies. Never disclose preview credentials.

${await reference('start')}`;
  }
};

export const miniAppReferences = ['ui', 'store', 'chat'].map((section) => ({
  name: 'mini-app-' + section,
  requiredTools: ['run_command'],
  description: 'Official Mini App development reference: ' + section + '.',
  load: () => reference(section)
}));
