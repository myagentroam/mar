import { expect, type Locator } from '@playwright/test';
import type { MiniAppFrame } from './mini-app-runtime.js';

export async function checkWidgetFeedback(widget: Locator, dialog: Locator, appName: string) {
  await widget.evaluate(() => {
    const ui = (window as MiniAppFrame).mar.app.ui;
    void (async () => {
      const action = await ui.actionSheet({
        title: 'Choose',
        actions: [{ id: 'edit', label: 'Rename' }]
      });
      const text = await ui.prompt({
        title: 'New title',
        value: 'old',
        confirmText: 'Save name'
      });
      const ok = await ui.confirm({
        title: 'Continue',
        message: 'Do you agree?',
        cancelText: 'Decline'
      });
      document.body.dataset.feedback = JSON.stringify([action, text, ok]);
    })().catch((error) => {
      document.body.dataset.feedback = error.code;
    });
  });
  await expect(dialog).toContainText('Choose');
  await expect(dialog).not.toContainText(appName);
  await dialog.getByRole('button', { name: 'Rename' }).click({ timeout: 5000 });
  await expect(dialog).toContainText('New title');
  await expect(dialog).not.toContainText(appName);
  await dialog.getByRole('textbox').fill('');
  await dialog.getByRole('button', { name: 'Save name' }).click();
  await expect(dialog).toContainText('Do you agree?');
  await expect(dialog).not.toContainText(appName);
  await dialog.getByRole('button', { name: 'Decline' }).click();
  await expect(widget).toHaveAttribute('data-feedback', '["edit","",false]');
}
