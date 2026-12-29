import { downloadResource } from './file-download-action.js';

export function downloadDiffContent(text: string, path: string, tabId: number) {
  const name = `${path.split('/').at(-1) ?? 'changes'}.diff`;
  return downloadResource(
    ['diff', tabId, path],
    name,
    new Blob([text], { type: 'text/plain;charset=utf-8' })
  );
}
