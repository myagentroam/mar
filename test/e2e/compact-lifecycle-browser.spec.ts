import { expect, test, type Page } from '@playwright/test';
import { startPromptCompletionViteFixture } from './support/prompt-completion-vite.js';

import type { CompactState } from './support/compact-lifecycle-browser-app.js';

let fixture: Awaited<ReturnType<typeof startPromptCompletionViteFixture>>;

test.beforeAll(async () => {
  fixture = await startPromptCompletionViteFixture();
});

test.afterAll(async () => {
  await fixture?.close();
});

async function openTimeline(page: Page, query = ''): Promise<void> {
  await page.goto(new URL(`/compact-lifecycle.html${query}`, fixture.url).toString());
}

async function update(page: Page, state: CompactState): Promise<void> {
  await page.evaluate((next) => window.__compactLifecycleHarness.update(next), state);
}

function prefix(page: Page) {
  return page.locator('[data-process-id="prefix"]');
}

async function expectInstalled(page: Page): Promise<void> {
  const compact = page.locator('article.context_compaction');
  const tail = page.locator('[data-process-id="tail"]');
  await expect(compact).toHaveCount(1);
  await expect(compact.locator('.conversation-record-icon')).toBeVisible();
  await expect(compact.locator('summary')).toHaveCount(0);
  await expect(compact.locator('.conversation-item-heading strong')).toHaveCSS(
    'font-weight',
    '400'
  );
  await expect(compact.locator('.conversation-item-heading strong')).toHaveText(
    'Context compacted'
  );
  await expect(prefix(page).locator('.process-summary')).toHaveCount(0);
  await expect(prefix(page).locator('.process-activity-label')).toHaveText('Completed');
  await expect(tail.locator('.process-summary')).toHaveText('Work after installation');
  expect(
    await prefix(page).evaluate(
      (old, next) =>
        !!(
          old.compareDocumentPosition(document.querySelector(next)!) &
          Node.DOCUMENT_POSITION_FOLLOWING
        ),
      'article.context_compaction'
    )
  ).toBe(true);
  expect(
    await compact.evaluate(
      (marker) =>
        !!(
          marker.compareDocumentPosition(document.querySelector('[data-process-id="tail"]')!) &
          Node.DOCUMENT_POSITION_FOLLOWING
        )
    )
  ).toBe(true);
  const heading = prefix(page).locator('.process-heading');
  if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
  await expect(prefix(page).locator('.reasoning-subtitle')).toHaveText('Work during preparation');
}

test('background Compact appears at installation in live and reopened history, not its anchor', async ({
  page
}) => {
  await openTimeline(page);
  await expect(page.locator('article.context_compaction')).toHaveCount(0);
  await expect(prefix(page).locator('.process-summary')).toHaveText('Work during preparation');
  await update(page, 'READY');
  await expect(page.locator('article.context_compaction')).toHaveCount(0);
  await update(page, 'COMPLETED');
  await expectInstalled(page);
  await openTimeline(page, '?history&missing-anchor');
  await expectInstalled(page);
});

test('a blocking wait updates the same Compact row when installed', async ({ page }) => {
  await openTimeline(page);
  await update(page, 'BLOCKING_WAITING');
  const compact = page.locator('article.context_compaction');
  await expect(compact.locator('.conversation-item-heading strong')).toHaveText(
    'Compacting context'
  );
  await expect(page.locator('[data-process-id]')).toHaveCount(1);
  await expect(prefix(page).locator('.process-summary')).toHaveText('Work during preparation');
  await compact.evaluate((element) => ((element as HTMLElement).dataset.stableCard = 'compact-1'));
  await update(page, 'COMPLETED');
  await expectInstalled(page);
  await expect(compact).toHaveAttribute('data-stable-card', 'compact-1');
});

for (const state of ['FAILED', 'CANCELLED', 'BLOCKING_FAILED'] as const) {
  test(`uninstalled Compact does not split work: ${state}`, async ({ page }) => {
    await openTimeline(page);
    if (state === 'BLOCKING_FAILED') await update(page, 'BLOCKING_WAITING');
    await update(page, state);
    const compact = page.locator('article.context_compaction');
    if (state === 'BLOCKING_FAILED')
      await expect(compact.locator('.conversation-item-heading strong')).toHaveText(
        'Context compaction failed'
      );
    else await expect(compact).toHaveCount(0);
    await expect(page.locator('[data-process-id]')).toHaveCount(1);
    await expect(prefix(page).locator('.process-summary')).toHaveText('Work during preparation');
  });
}
