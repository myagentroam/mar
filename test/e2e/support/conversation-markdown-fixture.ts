import { test, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './custom-theme-vite.js';

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/conversation-style.html');
});
test.afterAll(async () => fixture?.close());

export function streamBatch(input: ReturnType<Page['getByTestId']>) {
  // One event per server batch; multiline fill can dispatch intermediate values.
  return (text: string) =>
    input.evaluate((node: HTMLTextAreaElement, delta) => {
      node.value = delta;
      node.dispatchEvent(new Event('input'));
    }, text);
}

export function luminance(color: string) {
  const [r, g, b] = resolvedColorToHex(color)
    .slice(1)
    .match(/../gu)!
    .map((hex) => {
      const channel = parseInt(hex, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export const source = [
  '// Preserve original whitespace when copying.',
  'type Task = { title: string; completed: boolean };',
  'const docs = "https://example.invalid/documentation/a-very-long-unbroken-path-that-stays-on-one-source-line-without-changing-the-original-copied-code";',
  '',
  'export function pendingTitles(tasks: Task[]): string[] {',
  '  return tasks.filter((task) => !task.completed).map((task) => task.title);',
  '}',
  ''
].join('\n');
