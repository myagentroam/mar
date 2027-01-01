import { expect, type Locator, type Page } from '@playwright/test';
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
      const renamed = await ui.prompt({ title: 'Rename note', value: 'Untitled' });
      const removed = await ui.prompt({
        title: 'Remove note',
        destructive: true,
        cancelText: 'Keep note'
      });
      const ok = await ui.confirm({
        title: 'Continue',
        message: 'Do you agree?',
        cancelText: 'Decline'
      });
      document.body.dataset.feedback = JSON.stringify([action, text, renamed, removed, ok]);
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
  const name = dialog.getByRole('textbox', { name: 'Rename note' });
  await expect(name).toBeFocused();
  await name.fill('速记');
  await name.press('Enter');
  await expect(dialog.getByRole('button', { name: 'Keep note' })).toBeFocused();
  const removal = dialog.getByRole('textbox', { name: 'Remove note' });
  await removal.fill('速记');
  await removal.press('Enter');
  await expect(removal).toBeFocused();
  await removal.press('Escape');
  await expect(dialog).toContainText('Do you agree?');
  await expect(dialog).not.toContainText(appName);
  await dialog.getByRole('button', { name: 'Decline' }).click();
  await expect(widget).toHaveAttribute('data-feedback', '["edit","","速记",null,false]');
}

export async function checkTodoListToast(capture: Page) {
  const f = capture.frameLocator('iframe');
  await f.locator('main').evaluate(() => {
    void (window as MiniAppFrame).mar.app.ui.toast({
      message: '切换到自定义排序后可调整顺序。',
      tone: 'info'
    });
  });
  const toast = f.locator('.mini-app-toast .mar-ui-message');
  await expect(toast).toBeVisible();
  await toast.hover();
  const dir = process.env['MAR_NOTES_SHOTS'];
  if (dir) await capture.screenshot({ path: dir + '/toast.png', animations: 'disabled' });
  await expect(toast.locator(':scope > *')).toHaveCount(3);
  const centers = await toast.evaluate((el) =>
    Array.from(el.children, (node) => {
      const r = node.getBoundingClientRect();
      return r.top + r.height / 2;
    })
  );
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
}
