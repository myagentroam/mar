/** Source and packaged Node share the English Help layout. No second authoring tree. */
const root = new URL('../', import.meta.url);
export const miniAppHelp = new URL(
  root.pathname.endsWith('/dist/') ? 'mini-app-help/' : '../../docs/help/en-US/workbench/',
  root
);
