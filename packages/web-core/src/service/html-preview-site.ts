/** The Aside uses the account URL. External preview adds a scoped grant to the same path. */
export type OpenHtmlSite = (path: string) => string;
export function htmlSiteUrl(base: string, path: string): string {
  return base + '/html-preview/' + path.split('/').map(encodeURIComponent).join('/');
}

export function workspaceHtmlSite(nodeId: string, workspaceId: string, path: string) {
  return htmlSiteUrl(
    `/api/nodes/${encodeURIComponent(nodeId)}/workspaces/${encodeURIComponent(workspaceId)}`,
    path
  );
}
