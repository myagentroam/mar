import type { Page } from '@playwright/test';

export async function selectMobileMode(page: Page, name: string | RegExp): Promise<void> {
  await page.getByTestId('workbench-brand').getByRole('button').click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
}
