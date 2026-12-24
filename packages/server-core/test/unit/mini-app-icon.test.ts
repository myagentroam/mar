import { expect, it } from 'vitest';
import { createMiniAppIcons, miniAppIconType } from '../../src/mini-apps/mini-app-icon.js';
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

it('renders only the requested workbench size without changing installation icons', async () => {
  const render = createMiniAppIcons();
  const svg = Buffer.from('<svg viewBox="0 0 32 32"><rect width="32" height="32"/></svg>');
  for (const size of [32, 48, 64, 96, 180] as const) {
    const { icons } = await render('icon.svg', svg, size);
    expect([...icons.keys()]).toEqual([size]);
    const png = icons.get(size)!;
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    expect((await render('icon.svg', svg, size)).icons.get(size)).toBe(png);
  }
  expect([...(await render('icon.svg', svg)).icons.keys()]).toEqual([32, 180, 192, 512]);
  expect((await render('icon.svg', Buffer.from('<script/>'), 48)).icons.size).toBe(0);
});
