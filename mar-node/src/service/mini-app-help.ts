import { readFile } from 'node:fs/promises';
/** Source and packaged Node share the English Help layout. No second authoring tree. */
const root = new URL('../', import.meta.url);
export const miniAppHelp = new URL(
  root.pathname.endsWith('/dist/') ? 'mini-app-help/' : '../../docs/help/en-US/workbench/',
  root
);

/** Adapt the public development page to the flat, read-only Chat mount. */
export async function appReference() {
  const guide = await readFile(new URL('mini-app-development.md', miniAppHelp), 'utf8');
  return `For HTML entries only: MAR UI and Vue are available via mar:ui without a build step.
Widget: Prefer standard MAR UI controls and the workbench theme by default.
Standalone: Prioritize the user's intent. Use standard MAR UI controls when they fit.
Before using MAR UI controls, read /mar-app/references/ui.md. Use public --mar-ui-* CSS variables, not internal workbench tokens. Do not query the client for colors.
For shared pages check (await mar.app.context.get()).surface, not viewport size. Use mar.app.store, not mar.app.data. Keep keys and record formats stable. Use button actions instead of form submissions. Match native controls to the page's color scheme.

${guide
  .replace(/^---[\s\S]*?\n---\s*/u, '')
  .replaceAll('](mini-apps/', '](/mar-app/references/')
  .replace(/\[([^\]]+)\]\(mini-apps\.md\)/gu, '$1')}`;
}
