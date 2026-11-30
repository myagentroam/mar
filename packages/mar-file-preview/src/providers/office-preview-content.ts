// Office providers read a caller-supplied URL and keep document links inert.
export async function readOfficeBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('Office preview source is unavailable.');
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  return bytes;
}

export function makeLinksInert(target: Element): void {
  const anchors = target.matches('a') ? [target] : target.querySelectorAll('a');
  for (const anchor of anchors) {
    anchor.removeAttribute('href');
    anchor.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
  }
}
