import { expect, type Locator, type Page } from '@playwright/test';

export async function checkBrowserAsideBudget(page: Page, aside: Locator, main: Locator) {
  const width = (target: Locator) => target.evaluate((el) => el.getBoundingClientRect().width);
  const drag = async () => {
    const handle = await aside.locator('.workbench-aside-resize').boundingBox();
    if (!handle) throw new Error('Missing browser resize handle');
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 80);
    await page.mouse.down();
    await page.mouse.move(1, handle.y + 80, { steps: 6 });
    expect(await width(main)).toBe(360);
    await page.mouse.up();
    await expect.poll(() => width(main)).toBe(360);
    return width(aside);
  };
  const settled = () =>
    expect
      .poll(() =>
        page
          .locator('.workbench, .workspace-grid')
          .or(aside)
          .evaluateAll((els) => els.flatMap((el) => el.getAnimations()).length)
      )
      .toBe(0);
  await settled();
  const initial = await drag();
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await expect.poll(() => width(main)).toBeGreaterThan(400);
  await settled();
  const expanded = await drag();
  expect(expanded).toBeGreaterThan(initial);
  const probe = await main.evaluateHandle((el) => {
    let minimum = el.getBoundingClientRect().width;
    let tracks = '';
    const observer = new ResizeObserver(() => {
      const width = el.getBoundingClientRect().width;
      if (width < minimum) {
        minimum = width;
        tracks = el.parentElement
          ? getComputedStyle(el.parentElement).gridTemplateColumns
          : 'detached';
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      return { minimum, tracks };
    };
  });
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await settled();
  await expect.poll(() => width(aside)).toBe(initial);
  await expect.poll(() => width(main)).toBe(360);
  const { minimum, tracks } = await probe.evaluate((stop) => stop());
  expect(minimum, tracks).toBeGreaterThanOrEqual(360);
  await probe.dispose();
}
