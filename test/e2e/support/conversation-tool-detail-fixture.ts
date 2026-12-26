import { expect, test, type Locator } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-tool-detail.html', {
    protocolSource: true
  });
});
test.afterAll(async () => {
  await fixture?.close();
});

export async function expectUnclippedDetail(content: Locator) {
  await content.evaluate(async (element) => {
    const animations = new Set<Animation>();
    for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement)
      for (const animation of ancestor.getAnimations()) animations.add(animation);
    await Promise.all([...animations].map((animation) => animation.finished));
  });
  // Reveal the final geometry, not an ancestor temporarily clipped by its disclosure animation.
  await content.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      content.evaluate((element) => {
        const bottom = element.getBoundingClientRect().bottom;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          if (
            ['hidden', 'clip'].includes(getComputedStyle(parent).overflowY) &&
            parent.getBoundingClientRect().bottom < bottom - 1
          )
            return false;
        }
        return true;
      })
    )
    .toBe(true);
}

export async function openWebCall(group: Locator) {
  await group.locator('> summary').click();
  await group.locator('.conversation-tool-detail > summary').click();
}
