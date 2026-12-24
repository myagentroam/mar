/** The Aside and a top-level tab navigate to exactly the same authenticated URL. */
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
