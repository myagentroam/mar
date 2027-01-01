import { expect, type Page } from '@playwright/test';

interface RecordedWrite {
  readonly url: string;
  readonly body: string;
}

export async function replaceActiveConversationMessage(
  page: Page,
  writes: readonly RecordedWrite[]
): Promise<void> {
  const composer = page.getByPlaceholder(
    '输入 @ 提及文件或文件夹、$ 引用密钥，向 MAR Agent 提问...'
  );
  await composer.fill('替换当前运行。');
  await composer.press('Control+Enter');
  await expect.poll(() => writes.filter((entry) => entry.url.endsWith('/messages')).length).toBe(2);
  expect(
    JSON.parse(
      writes.filter((entry) => entry.url.endsWith('/messages'))[1]?.body ?? '{}'
    ) as Record<string, unknown>
  ).toMatchObject({
    prompt: '替换当前运行。',
    attachmentIds: [],
    modelId: 'model-1',
    deliveryIntent: 'REPLACE_CURRENT'
  });
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeEnabled();
  await composer.press('Escape');
  await expect
    .poll(() => writes.filter((entry) => entry.url.endsWith('/interrupt')).length)
    .toBe(1);
  expect(writes.find((entry) => entry.url.endsWith('/interrupt'))?.body).toBe('{}');
}
