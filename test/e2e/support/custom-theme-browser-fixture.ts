import { resolvedColorToHex } from '../../../packages/web-core/src/util/theme-palette.js';
import { test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './custom-theme-vite.js';
import { UI_THEME_COLORS } from '../../../packages/web-core/src/model/theme-colors.js';

export function colorContrast(color: string, background: string): number {
  const luminance = (value: string): number => {
    const hex = resolvedColorToHex(value);
    const channels = [1, 3, 5].map((offset) => {
      const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
  };
  const values = [luminance(color), luminance(background)].sort((a, b) => b - a);
  return (values[0]! + 0.05) / (values[1]! + 0.05);
}

export async function applyTheme(page: Page, scheme: string) {
  await page.evaluate(async (scheme) => {
    const { themePreferenceService } = await import(
      `${location.origin}/packages/web-core/src/service/theme-preference-service.ts`
    );
    themePreferenceService().setTheme(scheme === 'Light' ? 'daylight' : 'dark');
  }, scheme);
}

export async function applyColors(page: Page, colors: Record<string, string>) {
  const fields = new Map<string, string>(
    UI_THEME_COLORS.map(({ token, property }) => [token, property])
  );
  await page.addStyleTag({
    content: `html.console-ui:root{${Object.entries(colors)
      .map(
        ([key, value]) =>
          `${key}:${value};${fields.has(key) ? fields.get(key) + ':' + value + ';' : ''}`
      )
      .join('')}}`
  });
}

export let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/custom-theme.html');
});
test.afterAll(async () => {
  await fixture?.close();
});
test.beforeEach(async ({ page }) => {
  page.on('pageerror', (error) => console.error(error.message));
  await page.goto(`${fixture.url}custom-theme.html`);
});
