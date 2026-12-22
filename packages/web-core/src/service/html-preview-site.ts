/** The caller supplies the current Watch and domain endpoint. Each browser load
 * owns exactly one site, including its release on navigation or unmount. */
export type OpenHtmlSite = (
  path: string,
  previewId: string,
  signal: AbortSignal
) => Promise<{ url: string }>;
export function createHtmlSiteOpener(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  target: () => {
    url: string;
    workbenchConnectionId: string | undefined;
    watchId: string | undefined;
  }
): OpenHtmlSite {
  return async (path, previewId, signal) => {
    const { url, workbenchConnectionId, watchId } = target();
    if (!workbenchConnectionId || !watchId) throw new Error('FILE_PREVIEW_UNAVAILABLE');
    const identity = { workbenchConnectionId, watchId, previewId };
    signal.addEventListener(
      'abort',
      () => {
        void request(url, {
          method: 'POST',
          body: JSON.stringify({ ...identity, action: 'close' })
        }).catch(() => undefined);
      },
      { once: true }
    );
    return request<{ url: string }>(url, {
      method: 'POST',
      body: JSON.stringify({ ...identity, action: 'open', path }),
      signal
    });
  };
}
