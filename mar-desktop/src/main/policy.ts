/** Only the local connection form can select a persistent server partition. */
export function serverAddress(input: string) {
  if (!URL.canParse(input) || /[?#]/.test(input)) return;
  const u = new URL(input);
  if (u.username || u.password || !['https:', 'http:'].includes(u.protocol)) return;
  return u.href;
}
/** Root, index and Console are entry aliases, not distinct login or window profiles. */
export function serverRoot(address: string) {
  const base = new URL(address);
  base.pathname = base.pathname.replace(/\/(console|index\.html)\/?$/, '/').replace(/\/?$/, '/');
  return base;
}
export function inside(address: string, input: string) {
  if (!URL.canParse(input)) return false;
  const base = serverRoot(address),
    url = new URL(input);
  const path = base.pathname;
  return (
    !url.username &&
    !url.password &&
    url.origin === base.origin &&
    (url.pathname === path.slice(0, -1) || url.pathname.startsWith(path))
  );
}
export function workbench(address: string, input: string) {
  if (!inside(address, input)) return false;
  const url = new URL(input);
  const root = serverRoot(address).pathname.slice(0, -1);
  return (
    [
      root,
      root + '/',
      root + '/console',
      root + '/console/',
      root + '/index.html',
      root + '/index.html/'
    ].includes(url.pathname) &&
    ![...url.searchParams.keys()].some((key) =>
      /^(standalone|share|htmlPreview|markdownPreview|fencePreview|remoteDesktop)/i.test(key)
    )
  );
}
/** Clipboard access follows the Console document, not the entire server origin. */
export function clipboardPage(address: string, input: string) {
  if (workbench(address, input)) return 'main';
  if (!inside(address, input)) return;
  const { pathname, searchParams: q } = new URL(input);
  if (
    pathname !== serverRoot(address).pathname + 'console' ||
    !q.get('nodeId') ||
    [...q.keys()].some((key) => /^(share|markdownPreview|fencePreview)/i.test(key))
  )
    return;
  if (q.get('remoteDesktop') === '1' && !q.has('standaloneFile') && !q.has('htmlPreview'))
    return 'remote';
  if (
    q.get('standaloneFile') === '1' &&
    q.get('workspaceId') &&
    q.get('path') &&
    !q.has('remoteDesktop')
  )
    return q.get('htmlPreview') === '1' ? 'html' : 'file';
}

export const mainMinimum = { width: 800, height: 600 };
// Keep the CSS viewport above the Web breakpoint without changing the user's preference.
export function effectiveZoom(preferred: number, width: number) {
  return Math.max(80, Math.min(preferred, 150, Math.floor((width / 768) * 10) * 10));
}
type Bounds = { x: number; y: number; width: number; height: number };
export function restoreBounds(
  bounds: Bounds,
  areas: Bounds[],
  minimum = { width: 420, height: 300 }
) {
  const area =
    areas.find(
      (a) =>
        bounds.x >= a.x && bounds.y >= a.y && bounds.x < a.x + a.width && bounds.y < a.y + a.height
    ) ?? areas[0];
  const width = Math.min(area.width, Math.max(minimum.width, bounds.width)),
    height = Math.min(area.height, Math.max(minimum.height, bounds.height));
  return {
    width,
    height,
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))
  };
}
// Only known color slots may cross from a remote workbench into trusted local pages.
export const localColorProperties = [
  'primary-button-bg',
  'primary-button-fg',
  'primary-button-hover',
  'primary-button-active',
  'primary-button-border',
  'control-primary-fg',
  'control-primary-hover',
  'control-primary-active',
  'control-focus',
  'control-color-danger',
  'control-color-warning',
  'control-color-success',
  'color-danger-text',
  'color-danger-bg',
  'color-success-text',
  'color-success-bg',
  'color-warning-text',
  'color-warning-bg',
  'text-secondary',
  'text-muted',
  'text-disabled',
  'fill-soft',
  'fill-selection',
  'fill-row-hover',
  'border-default',
  'border-subtle',
  'border-medium',
  'border-strong',
  'shadow-soft',
  'shadow-medium',
  'overlay-scrim',
  'overlay-border'
].map((name) => '--mar-ui-' + name);

export interface Palette {
  ui?: Record<string, string>;
  page: string;
  chrome: string;
  text: string;
  panel: string;
  accent: string;
  dark: boolean;
}
export function palette(value: unknown): Palette | undefined {
  if (!value || typeof value !== 'object') return;
  const { page, chrome, text, panel, accent, dark } = value as Palette;
  if (
    typeof dark !== 'boolean' ||
    ![page, chrome, text, panel, accent].every(
      (color) => typeof color === 'string' && /^#[a-f\d]{6}$/i.test(color)
    )
  )
    return;
  const result: Palette = { page, chrome, text, panel, accent, dark };
  const { ui } = value as Palette;
  if (ui && typeof ui === 'object') {
    for (const key of localColorProperties) {
      const color = ui[key];
      if (typeof color === 'string' && /^#[a-f\d]{6}(?:[a-f\d]{2})?$/i.test(color))
        (result.ui ??= {})[key] = color;
    }
  }
  return result;
}
/** Exceptions belong only to the configured MAR endpoint, never to SSO or external content. */
export function isMarCertificate(address: string, url: string) {
  if (!URL.canParse(url)) return false;
  const peer = new URL(url);
  if (peer.protocol === 'wss:') peer.protocol = 'https:';
  return peer.protocol === 'https:' && peer.origin === new URL(address).origin;
}

/** Public reference pages need no Console session, unlike shares, apps and editors. */
export function browserDocument(address: string, input: string) {
  if (!URL.canParse(input)) return false;
  const url = new URL(input),
    root = serverRoot(address);
  if (url.origin !== root.origin || url.username || url.password) return false;
  // The mount point itself is a Console alias, even below /docs/.
  if (url.pathname === root.pathname.slice(0, -1) || url.pathname === root.pathname) return false;
  const path = url.pathname.startsWith(root.pathname)
    ? url.pathname.slice(root.pathname.length)
    : url.pathname.slice(1);
  if (path === 'docs' || path.startsWith('docs/') || path === 'THIRD_PARTY_NOTICES.txt')
    return true;
  // Console links are root-relative. When mounted at /docs/ itself, only
  // public manual paths should win over the local Console and API routes.
  return (
    root.pathname === '/docs/' &&
    /^(?:en-US\/)?(?:administration|concepts|deployment|getting-started|operations|reference|runners|troubleshooting|workbench)\//.test(
      path
    )
  );
}

/** Only the two link-bearing preview routes may leave the selected MAR partition. */
export function browserPreview(address: string, input: string) {
  if (!inside(address, input)) return false;
  const u = new URL(input),
    q = u.searchParams;
  const relative = u.pathname.slice(serverRoot(address).pathname.length);
  if (relative === 'console')
    return (
      q.get('standaloneFile') === '1' &&
      (q.get('markdownPreview') === '1' || q.get('htmlPreview') === '1') &&
      /^#preview=[a-f0-9]{64}$/u.test(u.hash)
    );
  return (
    /^api\/nodes\/[^/]+\/(workspaces|conversations)\/[^/]+\/html-preview\/.+\.html?$/iu.test(
      relative
    ) && /^[a-f0-9]{64}$/u.test(q.get('__mar_preview') ?? '')
  );
}
