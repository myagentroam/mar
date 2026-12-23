/** Execution guidance is discoverable only alongside the hosted Chat tool. */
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
  requiredTools: ['app'],
  description:
    'Create, improve, preview or publish interactive tools in Chat, including one-off utilities, personal apps, daily trackers, calculators and dashboards (MAR Mini Apps). Load even if the user does not say “app”, but not for ordinary data updates.',
  async load() {
    return `Use app in Chat. Identify an existing app by appId, not by name. Read it first, compare snapshotId with draftSnapshotId and merge against the current draft. Save a full replacement file set, never a partial patch. A save with no appId creates a separate app. Keep expectedDraftSnapshotId exactly as reviewed. If the outcome is unknown, list and read before retrying. A conflict is not permission to overwrite. If read reports needsAdaptation, update the source using these references and set adaptToCurrent:true on save. Never change a number to bypass adaptation. Recheck the exact draft before publishing.
For Chat-side data updates use data.get/list/set/delete with appId and ifRevision for mutations. A revision conflict requires reconciliation, not a blind retry. Keep credentials out of URLs, messages, source and logs.
For persistent records, load mini-app-store before coding. Inside the app use mar.app.store, not mar.app.data. Keep the same keys and record format across edits. Load mini-app-ui or mini-app-chat only when needed. The sandbox blocks form submission, including submit handlers. Use explicit button actions instead. Match native controls to the page's color scheme.

Verification and publication:
- Use the app API for all app operations: list, read, save, preview, publish and data access. Do not automate the workbench UI. Read back the exact saved snapshot and check its entry points and core logic. Use data.get/list to check existing records when relevant.
- Use Playwright only to inspect rendering. Prepare the browser first (mar-browser-use for the Chat browser). In one Code Mode call, request preview for the saved appId, snapshotId and surface immediately before navigating a temporary page to the single-use data.url. Never print, persist or share it. Inspect the iframe, then close only your test page. Check standalone and widget if both exist and share changed code.
- Preview uses real data. Do not enter test records, modify user data or trigger external actions for a visual check. Fix issues and recheck the latest draft. A preview ticket alone is not a visual check; report only what you actually verified and any important gaps.
- Publish only on explicit user intent. Pass appId, the approved draft's snapshotId and the reviewed publishedSnapshotId as expectedPublishedSnapshotId (null if unpublished). If the draft or release changed, reconcile first and ask before substituting another version. Skip publication only if the approved version is already live with the requested audience.
- For organization apps, check list and supply audience (members or managers). For an existing release, pass expectedAudience from the reviewed members flag (true: members, false: managers). On conflict, recheck the audience before retrying. Preserve the existing scope on updates unless asked to change it; ask if the intended scope is unclear. Confirm both the release and any requested audience change before reporting success.

Delivery:
- Focus on the user's task, not platform terminology. A working draft can be the whole delivery, especially for a one-off tool.
- Point to the saved draft's Chat card and suggest one concrete thing to try. If visual verification was unavailable, say so briefly. The user can try the draft without publishing.
- Invite feedback when useful. Offer publication if the user might want the tool in their app list, not after every edit. Approval of a design is not a request to publish.
- Apply follow-up changes to the same app unless the user asks for a separate one. Across chats, use list and read to find it. If the target is ambiguous, ask which app they mean rather than guessing or creating a duplicate.
- When revising a published app, distinguish the draft from the live version. After publication, mention pinning or sharing only if useful and available on the card.
- Keep internal IDs and snapshot references out of ordinary replies. Never disclose preview credentials.

${await reference('start')}`;
  }
};

export const miniAppReferences = ['ui', 'store', 'chat'].map((section) => ({
  name: 'mini-app-' + section,
  requiredTools: ['app'],
  description: 'Official Mini App development reference: ' + section + '.',
  load: () => reference(section)
}));
