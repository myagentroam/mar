import { expect, it } from 'vitest';
import { miniAppIconType } from '../../src/mini-apps/mini-app-icon.js';
it('only admits bounded static shapes for launcher icons', () => {
  const icon = (body: string) =>
    miniAppIconType(
      'i.svg',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' + body + '</svg>')
    );
  expect(icon('<rect width="64" height="64" fill="#c23600"/><path d="M0 0h20v30z"/>')).toBe(
    'image/svg+xml'
  );
  for (const body of [
    '<script/>',
    '<use href="x"/>',
    '<circle onload="run()"/>',
    '<g style="filter:none"/>',
    '<path fill="url(#remote)"/>',
    '<path/>'.repeat(300)
  ])
    expect(icon(body)).toBeUndefined();
  expect(miniAppIconType('x.png', Buffer.alloc(40))).toBeUndefined();
});
