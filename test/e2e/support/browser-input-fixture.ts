import { expect, type Page } from '@playwright/test';
import type {
  BrowserAttachmentMessage,
  BrowserPageInput
} from '../../../packages/protocol/src/index.js';
import { BrowserPageView } from '../../../mar-node/src/browser/browser-page-view.js';

export async function attach(
  page: Page,
  remote: Page,
  url: string,
  observeCopy?: (lastAction: BrowserPageInput | undefined) => void,
  observePaste?: () => void
) {
  const actions: BrowserPageInput[] = [];
  const view = new BrowserPageView(remote);
  let ordered = Promise.resolve();
  await page.exposeFunction('fixtureInput', (action: BrowserPageInput) => {
    actions.push(action);
    ordered = ordered.then(() => view.input(action));
    return ordered;
  });
  await page.exposeFunction('fixtureCopy', async () => {
    observeCopy?.(actions.at(-1));
    await ordered;
    // The fixture uses two tabs of the same browser, unlike a real Node.
    await remote.bringToFront();
    try {
      return await view.selectedText();
    } finally {
      await page.bringToFront();
    }
  });
  await page.exposeFunction(
    'fixtureContext',
    async (id: string, point?: { x: number; y: number }) => {
      await ordered;
      await remote.bringToFront();
      try {
        return await view.contextMenu.open(id, point);
      } finally {
        await page.bringToFront();
      }
    }
  );
  await page.exposeFunction(
    'fixturePaste',
    async (message: Extract<BrowserAttachmentMessage, { type: 'context.paste' }>) => {
      await remote.bringToFront();
      try {
        await view.contextMenu.paste(message.id, message.text);
        observePaste?.();
      } finally {
        await page.bringToFront();
      }
    }
  );
  await page.setViewportSize({ width: 880, height: 760 });
  await page.goto(`${url}browser-input.html`);
  await expect(page.locator('canvas')).toHaveJSProperty('width', 800);
  return actions;
}

export function canvasPoint(page: Page, x: number, y: number) {
  return page.locator('canvas').evaluate(
    (canvas: HTMLCanvasElement, point) => {
      const box = canvas.getBoundingClientRect();
      const scale = Math.min(box.width / canvas.width, box.height / canvas.height);
      return {
        clientX: box.x + (box.width - canvas.width * scale) / 2 + point.x * scale,
        clientY: box.y + (box.height - canvas.height * scale) / 2 + point.y * scale
      };
    },
    { x, y }
  );
}
