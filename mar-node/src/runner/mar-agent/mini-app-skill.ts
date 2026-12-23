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
    'Create, update, preview and publish MAR Mini Apps. Load when developing an app, not for ordinary data updates.',
  async load() {
    return `Use app in Chat. Identify an existing app by appId, not by name. Read it first, compare snapshotId with draftSnapshotId and merge against the current draft. Save a full replacement file set, never a partial patch. A save with no appId creates a separate app. Keep expectedDraftSnapshotId exactly as reviewed. If the outcome is unknown, list and read before retrying. A conflict is not permission to overwrite. If read reports needsAdaptation, update the source using these references and set adaptToCurrent:true on save. Never change a number to bypass adaptation. Preview again before publishing.
For Chat-side data updates use data.get/list/set/delete with appId and ifRevision for mutations. A revision conflict requires reconciliation, not a blind retry. Keep credentials out of URLs, messages, source and logs.
Use preview with the specific appId, snapshotId and surface standalone or widget. Use the transient URL only for navigation with a temporary Playwright page. Do not print, persist or forward it. Preview affects real data; do not cause unauthorized external side effects. Test both surfaces if shared code changed. Close only your test pages. Report exactly which interactions ran for which snapshot and any skipped checks. Deliver the appId and snapshotId, not a ticket. A saved draft is neither tested nor published. Publish only on explicit intent with snapshotId and expectedPublishedSnapshotId (null for a first publication). Load mini-app-ui, mini-app-store or mini-app-chat with skill_load only when needed.\n${await reference('start')}`;
  }
};

export const miniAppReferences = ['ui', 'store', 'chat'].map((section) => ({
  name: 'mini-app-' + section,
  requiredTools: ['app'],
  description: 'Official Mini App development reference: ' + section + '.',
  load: () => reference(section)
}));
