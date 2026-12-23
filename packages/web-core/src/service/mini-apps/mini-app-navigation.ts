/** Preserve only a fixed same-origin application route and a business fragment.
 * Share entry and single-use tokens never transit the login page. */
export function miniAppLoginPath(appId: string, snapshotId?: string) {
  const search = new URLSearchParams({ miniApp: appId });
  if (snapshotId) search.set('snapshot', snapshotId);
  return '/console?' + search + (location.hash.startsWith('#/') ? location.hash : '');
}
export function authenticatedMiniAppTarget(url: URL) {
  if (url.pathname !== '/console') return;
  const id = url.searchParams.get('miniApp'),
    snapshot = url.searchParams.get('snapshot');
  const valid = /^[a-f0-9-]{36}$/u;
  if (!id || !valid.test(id) || (snapshot !== null && !valid.test(snapshot))) return;
  return (
    '/apps/' +
    id +
    '/' +
    (snapshot ? 'snapshots/' + snapshot + '/' : '') +
    (url.hash.startsWith('#/') ? url.hash : '')
  );
}
