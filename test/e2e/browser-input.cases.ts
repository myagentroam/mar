import { attach, canvasPoint } from './support/browser-input-fixture.js';
import { writeBrowserRecord } from '../../packages/protocol/src/browser-stream.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import type {
  BrowserPageInput,
  BrowserPickOperation,
  BrowserPickResult,
  BrowserTabSnapshot
} from '../../packages/protocol/src/index.js';
import { sameBrowserElement } from '../../mar-node/src/browser/browser-element-pick.js';
import {
  browserLaunchOptions,
  createBrowserLauncher
} from '../../mar-node/src/browser/browser-launcher.js';
import { BrowserPageView } from '../../mar-node/src/browser/browser-page-view.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
const pickRect = { x: 120, y: 110, width: 160, height: 65 };
const pickerSnapshot = {
  element: 'button',
  label: 'Save changes',
  text: '<button> — Save changes'
};
const pickerCandidate = '64d4d952-12f2-4ce4-887f-e887cb9c7da5';
function pickerResponse(operation: BrowserPickOperation): BrowserPickResult {
  if (operation.action === 'confirm') return { status: 'confirmed', snapshot: pickerSnapshot };
  return { status: 'preview', candidateId: pickerCandidate, rect: pickRect };
}
test('Browser tab audio plays, mutes and resumes without activating the sounding tab', async ({
  page
}, testInfo) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  const root = await mkdtemp(join(tmpdir(), 'mar-tab-audio-'));
  try {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'AudioDecoder', { value: undefined });
      Object.defineProperty(window, 'EncodedAudioChunk', { value: undefined });
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        if (
          this.buffer?.sampleRate === 48000 &&
          this.buffer.getChannelData(0).some((sample) => Math.abs(sample) > 0.1)
        )
          document.body.dataset.played = 'true';
        start.apply(this, args);
      };
    });
    await page.goto(`${fixture.url}browser-input.html?blank-tab&audio`);
    await page.getByRole('tab', { name: 'Example page' }).click();
    // Persist the extension worker from before tab capture was introduced.
    const extension = join(root, 'profile-data-extension');
    const profile = join(root, 'profiles', 'a'.repeat(64), 'data');
    const worker = 'mar-profile-data.js';
    await mkdir(extension);
    await writeFile(
      join(extension, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'MAR Profile Data',
        version: '1.0',
        permissions: ['browsingData', 'history', 'favicon'],
        background: { service_worker: worker }
      })
    );
    await writeFile(
      join(extension, worker),
      'chrome.runtime.onInstalled.addListener(() => {});\nchrome.runtime.onStartup.addListener(() => {});\n'
    );
    const prior = await chromium.launchPersistentContext(
      profile,
      browserLaunchOptions(extension, join(root, 'downloads'))
    );
    try {
      const registered = prior.serviceWorkers()[0] ?? (await prior.waitForEvent('serviceworker'));
      await expect
        .poll(() =>
          registered.evaluate(
            () =>
              (globalThis as unknown as { registration: ServiceWorkerRegistration }).registration
                .active?.state
          )
        )
        .toBe('activated');
      await prior.addCookies([
        { name: 'fixture', value: 'kept', url: fixture.url, expires: Date.now() / 1000 + 3600 }
      ]);
    } finally {
      await prior.close();
    }
    const instance = await createBrowserLauncher(root, join(root, 'profiles'), () => {}).launch(
      profile
    );
    try {
      expect(await instance.context.cookies(fixture.url)).toContainEqual(
        expect.objectContaining({ name: 'fixture', value: 'kept' })
      );
      const remote = instance.context.pages()[0]!;
      const unsubscribe = instance.data.audio.subscribe((_, data) => {
        const wire = writeBrowserRecord({
          type: 'opus',
          tabId: '64d4d952-12f2-4ce4-887f-e887cb9c7da5',
          data
        });
        void page
          .evaluate((wire) => {
            document.dispatchEvent(new CustomEvent('fixture-audio', { detail: wire }));
          }, Array.from(wire))
          .catch(() => {});
      });
      try {
        await remote.mouse.click(5, 5);
        await remote.evaluate(() => {
          const context = new AudioContext();
          const tone = context.createOscillator();
          tone.connect(context.destination);
          tone.start();
        });
        const mute = page.getByRole('button', { name: /^Mute / });
        await expect(mute).toBeVisible();
        await expect(page.locator('body')).toHaveAttribute('data-played', 'true');
        await page
          .locator('.node-browser-tabs')
          .screenshot({ path: testInfo.outputPath('playing.png') });
        await mute.click();
        const unmute = page.getByRole('button', { name: /^Unmute / });
        await expect(unmute).toBeVisible();
        await page.setViewportSize({ width: 360, height: 640 });
        await page
          .locator('.node-browser-tabs')
          .screenshot({ path: testInfo.outputPath('muted.png') });
        await expect(page.getByRole('tab', { name: 'Example page' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        // Wait for real incoming blocks rather than inferring silence from the icon.
        await page.evaluate(() => {
          delete document.body.dataset.played;
          let remaining = 3;
          const count = () => {
            if (--remaining) return;
            document.removeEventListener('fixture-audio', count);
            document.body.dataset.receivedWhileMuted = 'true';
          };
          document.addEventListener('fixture-audio', count);
        });
        await expect(page.locator('body')).toHaveAttribute('data-received-while-muted', 'true');
        await expect(page.locator('body')).not.toHaveAttribute('data-played', 'true');
        await unmute.press('Enter');
        await expect(mute).toBeVisible();
        await expect(page.locator('body')).toHaveAttribute('data-played', 'true');
      } finally {
        unsubscribe();
      }
      await expect(page.getByRole('button', { name: /^Mute / })).toHaveCount(0);
    } finally {
      await instance.close();
    }
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});
test('Forced colors distinguish active browser modes without pointer or focus', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
    await page.exposeFunction('fixturePick', pickerResponse);
    await page.exposeFunction('fixtureInput', () => {});
    await page.goto(`${fixture.url}browser-input.html?pick`);
    for (const name of ['Reference element', 'Page keyboard mode']) {
      const button = page.getByRole('button', { name, exact: true });
      await expect(button).toHaveAttribute('aria-pressed', 'false');
      await page.mouse.move(0, 0);
      const inactive = await button.screenshot();
      await button.click();
      await page.mouse.move(0, 0);
      await expect(button).toHaveAttribute('aria-pressed', 'true');
      await button.evaluate((element) => element.blur());
      await expect(button).not.toBeFocused();
      expect.soft(await button.screenshot(), name).not.toEqual(inactive);
      await button.click();
      await expect(button).toHaveAttribute('aria-pressed', 'false');
    }
  } finally {
    await fixture.close();
  }
});
test('Browser element picking toggles from the toolbar and clicks only into the bound draft', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  const operations: BrowserPickOperation[] = [];
  const normalInput: BrowserPageInput[] = [];
  const secondSnapshot = { ...pickerSnapshot, label: 'Cancel', text: '<button> — Cancel' };
  const secondCandidate = '93ac8667-168b-4d3e-94b8-94984809fbf9';
  let delayConfirmation = false;
  const delayed = Promise.withResolvers<BrowserPickResult>();
  try {
    await page.exposeFunction('fixturePick', (operation: BrowserPickOperation) => {
      operations.push(operation);
      if (operation.action === 'confirm') {
        if (delayConfirmation) return delayed.promise;
        if (operation.candidateId === secondCandidate)
          return { status: 'confirmed', snapshot: secondSnapshot };
      } else if (operation.point.x > 300) {
        return {
          status: 'preview',
          candidateId: secondCandidate,
          rect: { ...pickRect, x: 320 }
        };
      }
      return pickerResponse(operation);
    });
    await page.exposeFunction('fixtureInput', (input: BrowserPageInput) => normalInput.push(input));
    await page.goto(`${fixture.url}browser-input.html?pick`);
    const toolbar = page.getByRole('button', { name: 'Reference element', exact: true });
    const inactiveBackground = await toolbar.evaluate(
      (node) => getComputedStyle(node).backgroundColor
    );
    await expect(toolbar).toHaveAttribute('aria-pressed', 'false');
    await toolbar.click();
    await expect(toolbar).toHaveAttribute('aria-pressed', 'true');
    const { clientX, clientY } = await canvasPoint(page, 145, 138);
    await page.mouse.move(clientX, clientY);
    await expect(toolbar).not.toHaveCSS('background-color', inactiveBackground);
    const corner = await canvasPoint(page, pickRect.x, pickRect.y);
    const highlight = page.locator('.node-browser-pick-outline rect');
    await expect(highlight).toBeVisible();
    await expect(highlight).not.toHaveCSS('stroke', 'none');
    // The painted 2px stroke extends 1px beyond the candidate geometry.
    expect(await highlight.boundingBox()).toMatchObject({
      x: expect.closeTo(corner.clientX - 1, 0),
      y: expect.closeTo(corner.clientY - 1, 0)
    });
    expect(operations.at(-1)).toEqual({
      action: 'preview',
      point: { x: expect.closeTo(145, -1), y: expect.closeTo(138, -1) }
    });
    await expect(page.getByRole('group', { name: 'Reference element' })).toHaveCount(0);
    await page.mouse.click(clientX, clientY);
    const body = page.locator('body');
    await expect
      .poll(async () => JSON.parse((await body.getAttribute('data-quotes')) ?? '[]'))
      .toMatchObject([{ source: 'browser', ...pickerSnapshot }]);
    expect(normalInput).toEqual([]);
    await expect(toolbar).toHaveAttribute('aria-pressed', 'true');

    const second = await canvasPoint(page, 345, 138);
    await page.mouse.move(second.clientX, second.clientY);
    await expect(highlight).toBeVisible();
    await page.mouse.click(second.clientX, second.clientY);
    await expect
      .poll(async () => JSON.parse((await body.getAttribute('data-quotes')) ?? '[]'))
      .toMatchObject([
        { source: 'browser', ...pickerSnapshot },
        { source: 'browser', ...secondSnapshot }
      ]);
    const original = await body.getAttribute('data-quotes');

    await toolbar.click();
    await expect(toolbar).toHaveAttribute('aria-pressed', 'false');
    await page.mouse.click(clientX, clientY);
    await expect
      .poll(() => normalInput.filter(({ type }) => type === 'button'))
      .toMatchObject([{ edge: 'down' }, { edge: 'up' }]);
    await expect(toolbar).toHaveCSS('background-color', inactiveBackground);
    await expect(body).toHaveAttribute('data-quotes', original!);

    delayConfirmation = true;
    await toolbar.click();
    await page.mouse.move(clientX + 2, clientY);
    await expect(highlight).toBeVisible();
    await page.mouse.click(clientX + 2, clientY);
    await expect.poll(() => operations.filter(({ action }) => action === 'confirm').length).toBe(3);
    await page.evaluate(() => document.dispatchEvent(new Event('fixture-switch-quote-draft')));
    delayed.resolve({ status: 'confirmed', snapshot: { ...pickerSnapshot, label: 'Late result' } });
    await expect(toolbar).toHaveAttribute('aria-pressed', 'false');
    await expect(highlight).toHaveCount(0);
    await expect(body).toHaveAttribute('data-quotes', original!);
    expect(normalInput.filter(({ type }) => type === 'button')).toHaveLength(2);
  } finally {
    delayed.resolve({ status: 'stale' });
    await fixture.close();
  }
});
test('Escape closes browser element picking without affecting the page or existing references', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  const delayed = Promise.withResolvers<BrowserPickResult>();
  const input: BrowserPageInput[] = [];
  let confirmations = 0;
  try {
    await page.exposeFunction('fixturePick', (operation: BrowserPickOperation) =>
      operation.action === 'confirm' && ++confirmations === 2
        ? delayed.promise
        : pickerResponse(operation)
    );
    await page.exposeFunction('fixtureInput', (action: BrowserPageInput) => input.push(action));
    await page.goto(`${fixture.url}browser-input.html?pick`);
    const toggle = page.getByRole('button', { name: 'Reference element', exact: true });
    const highlight = page.locator('.node-browser-pick-outline');
    const more = page.getByRole('button', { name: 'Browser commands' });
    await toggle.click();
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.down('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    const { clientX, clientY } = await canvasPoint(page, 145, 138);
    await page.mouse.move(clientX, clientY);
    await expect(highlight).toBeVisible();
    await page.mouse.click(clientX, clientY);
    const body = page.locator('body');
    await expect
      .poll(async () => JSON.parse((await body.getAttribute('data-quotes')) ?? '[]'))
      .toEqual([{ id: expect.any(String), type: 'quote', source: 'browser', ...pickerSnapshot }]);
    const existing = (await body.getAttribute('data-quotes'))!;
    await page.mouse.move(clientX + 2, clientY);
    await expect(highlight).toBeVisible();
    await page.mouse.click(clientX + 2, clientY);
    await expect.poll(() => confirmations).toBe(2);
    await page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(highlight).toHaveCount(0);
    delayed.resolve({ status: 'confirmed', snapshot: { ...pickerSnapshot, label: 'Late result' } });
    await expect(body).not.toHaveAttribute('data-browser-closed');
    expect(input).toEqual([]);
    await page.mouse.click(clientX, clientY);
    await expect
      .poll(() => input.filter(({ type }) => type === 'button'))
      .toMatchObject([{ edge: 'down' }, { edge: 'up' }]);
    await expect(body).toHaveAttribute('data-quotes', existing);
  } finally {
    delayed.resolve({ status: 'stale' });
    await fixture.close();
  }
});
test('Escape still exits element picking after clicking outside the painted page', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.setViewportSize({ width: 1280, height: 640 });
    await page.goto(`${fixture.url}browser-input.html?pick`);
    const toggle = page.getByRole('button', { name: 'Reference element', exact: true });
    await toggle.click();
    const canvas = (await page.locator('canvas').boundingBox())!;
    const edge = await canvasPoint(page, 0, 300);
    expect(edge.clientX).toBeGreaterThan(canvas.x + 8);
    await page.mouse.click(canvas.x + 8, edge.clientY);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  } finally {
    await fixture.close();
  }
});
test('Touch-only browser hides element picking and forwards ordinary taps', async ({ browser }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 740 }
  });
  try {
    const page = await context.newPage();
    const operations: BrowserPickOperation[] = [];
    const input: BrowserPageInput[] = [];
    await page.exposeFunction('fixturePick', (operation: BrowserPickOperation) => {
      operations.push(operation);
      return pickerResponse(operation);
    });
    await page.exposeFunction('fixtureInput', (action: BrowserPageInput) => input.push(action));
    await page.goto(`${fixture.url}browser-input.html?pick`);
    await expect(page.locator('.node-browser-pick-toggle')).toBeHidden();
    const { clientX, clientY } = await canvasPoint(page, 145, 138);
    await page.touchscreen.tap(clientX, clientY);
    await expect
      .poll(() => input.filter(({ type }) => type === 'touch'))
      .toMatchObject([{ phase: 'start' }, { phase: 'end' }]);
    await expect(page.locator('body')).not.toHaveAttribute('data-quotes');
    expect(operations).toEqual([]);
  } finally {
    await context.close();
    await fixture.close();
  }
});
test('Browser element picking cancels a drag and keeps a click bound to the visible preview', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  const nextPreview = Promise.withResolvers<BrowserPickResult>();
  const confirmations: string[] = [];
  let previews = 0;
  let blockHover = false;
  try {
    await page.exposeFunction('fixturePick', (operation: BrowserPickOperation) => {
      if (operation.action === 'confirm') confirmations.push(operation.candidateId);
      else {
        previews++;
        if (blockHover) return nextPreview.promise;
      }
      return pickerResponse(operation);
    });
    await page.goto(`${fixture.url}browser-input.html?pick`);
    const toolbar = page.getByRole('button', { name: 'Reference element', exact: true });
    await toolbar.click();
    const { clientX, clientY } = await canvasPoint(page, 145, 138);
    const highlight = page.locator('.node-browser-pick-outline rect');
    await page.mouse.move(clientX, clientY);
    await expect(highlight).toBeVisible();
    await page.mouse.down();
    await page.mouse.move(clientX + 30, clientY);
    await page.mouse.move(clientX, clientY);
    await page.mouse.up();
    expect(confirmations).toEqual([]);

    blockHover = true;
    const oldPreviews = previews;
    await page.mouse.move(clientX + 2, clientY);
    await expect.poll(() => previews).toBeGreaterThan(oldPreviews);
    await page.mouse.click(clientX + 2, clientY);
    await toolbar.hover();
    await expect(highlight).toHaveCount(0);
    nextPreview.resolve({
      status: 'preview',
      candidateId: '93ac8667-168b-4d3e-94b8-94984809fbf9',
      rect: pickRect
    });
    await expect.poll(() => confirmations).toEqual([pickerCandidate]);
    await expect(page.locator('body')).toHaveAttribute('data-quotes', /Save changes/u);
  } finally {
    nextPreview.resolve({ status: 'stale' });
    await fixture.close();
  }
});
for (const followUp of ['hover', 'scroll', 'stale'] as const) {
  const description = {
    hover: 'previews the next hover after a slow confirmation',
    scroll: 'keeps a confirmed click when scrolling',
    stale: 'reports a rejected click even when another hover is queued'
  }[followUp];
  test(`Browser element picking ${description}`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
      protocolSource: true
    });
    const confirmation = Promise.withResolvers<BrowserPickResult>();
    const operations: BrowserPickOperation[] = [];
    const normalInput: BrowserPageInput[] = [];
    try {
      await page.exposeFunction('fixturePick', (operation: BrowserPickOperation) => {
        operations.push(operation);
        if (operation.action === 'confirm') return confirmation.promise;
        return {
          status: 'preview',
          candidateId: pickerCandidate,
          rect: operation.point.x > 300 ? { ...pickRect, x: 320 } : pickRect
        };
      });
      await page.exposeFunction('fixtureInput', (input: BrowserPageInput) =>
        normalInput.push(input)
      );
      await page.goto(`${fixture.url}browser-input.html?pick`);
      await page.getByRole('button', { name: 'Reference element', exact: true }).click();
      const first = await canvasPoint(page, 145, 138);
      const second = await canvasPoint(page, 345, 138);
      const highlight = page.locator('.node-browser-pick-outline rect');
      await page.mouse.move(first.clientX, first.clientY);
      await expect(highlight).toBeVisible();
      await page.mouse.click(first.clientX, first.clientY);
      await expect.poll(() => operations.at(-1)?.action).toBe('confirm');
      const throughConfirmation = operations.length;
      await page.mouse.move(second.clientX, second.clientY);
      if (followUp === 'scroll') {
        await page.mouse.wheel(0, 100);
        await expect.poll(() => normalInput.some(({ type }) => type === 'wheel')).toBe(true);
      }
      if (followUp === 'stale') {
        confirmation.resolve({ status: 'stale' });
        await expect(highlight).toHaveAttribute('x', '320');
        await expect(page.locator('body')).not.toHaveAttribute('data-quotes');
        await expect(page.getByText('The page or element changed. Select it again.')).toBeVisible();
        return;
      }
      confirmation.resolve({ status: 'confirmed', snapshot: pickerSnapshot });
      await expect(page.locator('body')).toHaveAttribute('data-quotes', /Save changes/u);
      if (followUp === 'scroll') {
        await expect(highlight).toHaveCount(0);
        expect(operations.slice(throughConfirmation)).toEqual([]);
      } else {
        await expect(highlight).toHaveAttribute('x', '320');
      }
    } finally {
      confirmation.resolve({ status: 'stale' });
      await fixture.close();
    }
  });
}
test('Node CDP element picking resolves nested controls and uses native text on scrolled, zoomed high-DPI pages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-browser-pick-'));
  const launcher = createBrowserLauncher(
    join(directory, 'runs'),
    join(directory, 'profiles'),
    () => {}
  );
  try {
    const launched = await launcher.launch();
    try {
      const remote = launched.context.pages()[0]!;
      await remote.setViewportSize({ width: 600, height: 450 });
      await remote.route('https://pick.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `
        <title>Settings</title>
        <style>body{height:2400px}section{position:absolute;top:980px;left:40px;padding:12px}iframe{width:160px;height:48px}</style>
        <section id="settings"><button id="save" onclick="this.dataset.clicked='yes'">Save changes<svg width="16" height="12"><rect id="icon" width="16" height="12" /></svg><span hidden>hidden-demo-text</span><span id="masked" style="-webkit-text-security:disc">masked-demo-text</span></button>
        <input type="password" value="private-form-value"><textarea>private-editor-text</textarea><br><canvas width="32" height="24"></canvas><iframe srcdoc="<button>Inner</button>"></iframe></section>`
        })
      );
      await remote.goto('https://pick.test/settings?token=private-url#secret');
      const view = new BrowserPageView(remote);
      await view.zoom('in');
      await view.zoom('in');
      await remote.evaluate(() => window.scrollTo(0, 1160));
      expect(await remote.evaluate(() => devicePixelRatio)).toBe(2);
      const center = async (selector: string) => {
        const { x, y, width, height } = (await remote.locator(selector).boundingBox())!;
        return { x: x + width / 2, y: y + height / 2 };
      };
      const hit = await view.pickElement(await center('#icon'));
      const buttonText = await remote.locator('#save').innerText();
      expect(buttonText).not.toMatch(/hidden-demo-text|masked-demo-text/u);
      expect(hit).toMatchObject({
        snapshot: {
          element: 'button',
          text: `<button> — ${buttonText}`,
          origin: 'https://pick.test',
          pageTitle: 'Settings',
          locatorHint: '#save'
        }
      });
      if (!hit || hit === 'unsupported') throw new Error('Expected the button hit');
      const bound = (await remote.locator('#save').boundingBox())!;
      expect(hit.rect.x).toBeCloseTo(bound.x);
      expect(hit.rect.y).toBeCloseTo(bound.y);
      const password = await view.pickElement(await center('input'));
      expect(password).toMatchObject({ snapshot: { element: 'input', text: '<input>' } });
      expect(
        JSON.stringify(password && password !== 'unsupported' && password.snapshot)
      ).not.toContain('private');
      expect(await view.pickElement(await center('textarea'))).toMatchObject({
        snapshot: { element: 'textarea', text: '<textarea>' }
      });
      expect(await view.pickElement(await center('canvas'))).toBe('unsupported');
      expect(await view.pickElement(await center('iframe'))).toBe('unsupported');
      await expect(remote.locator('#save')).not.toHaveAttribute('data-clicked');
    } finally {
      await launched.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test('Node CDP element picking omits editor text from a containing card and its fallback label', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-browser-pick-'));
  const launcher = createBrowserLauncher(
    join(directory, 'runs'),
    join(directory, 'profiles'),
    () => {}
  );
  try {
    const launched = await launcher.launch();
    try {
      const remote = launched.context.pages()[0]!;
      await remote.setContent(`
        <section id="card" style="margin:20px;padding:24px;width:380px">
          <h2>Account settings</h2>
          Review before saving
          <p>Order <span>AB</span><strong>12</strong><br>Confirmed<span contenteditable>draft-inline-text</span></p>
          <div><div id="editor" contenteditable="plaintext-only"><span>draft-editor-text</span></div></div>
          <textarea>draft-textarea-text</textarea><select><option>form-option-text</option></select>
          <span contenteditable="false">Public note</span>
          <span hidden>hidden-note-text</span>
          <span style="-webkit-text-security:disc">masked-note-text</span>
          <div hidden>hidden-mixed-text<span contenteditable>hidden-draft-text</span></div>
          <div style="-webkit-text-security:disc">masked-mixed-text<span contenteditable>masked-draft-text</span></div>
        </section>
        <div style="text-transform:uppercase">
          <label id="plain-build">Build ID: qa-17</label>
          <label id="check-build">Build ID: qa-17 <input type="checkbox" value="internal-value"></label>
          <label id="textarea-build" style="display:block">Build ID: qa-17 <textarea>default-draft</textarea></label>
        </div>`);
      await remote.locator('#textarea-build textarea').fill('current-draft');
      const view = new BrowserPageView(remote);
      const pick = async (selector: string, padding = false) => {
        const { x, y, width, height } = (await remote.locator(selector).boundingBox())!;
        return view.pickElement({
          x: x + (padding ? 8 : width / 2),
          y: y + (padding ? 8 : height / 2)
        });
      };
      expect(await pick('h2')).toMatchObject({ snapshot: { text: '<h2> — Account settings' } });
      expect(await pick('#editor')).toMatchObject({ snapshot: { label: '<div>', text: '<div>' } });
      for (const selector of ['#plain-build', '#check-build', '#textarea-build']) {
        const build = await pick(selector, true);
        expect(build).toMatchObject({
          snapshot: { label: 'BUILD ID: QA-17', text: '<label> — BUILD ID: QA-17' }
        });
        const confirmed = await pick(selector, true);
        if (!build || build === 'unsupported' || !confirmed || confirmed === 'unsupported')
          throw new Error('Expected to hit the build label');
        expect(sameBrowserElement(build, confirmed)).toBe(true);
      }
      expect(await pick('#check-build input')).toMatchObject({
        snapshot: { label: '<input>', text: '<input>' }
      });
      expect(await pick('#textarea-build textarea')).toMatchObject({
        snapshot: { label: '<textarea>', text: '<textarea>' }
      });
      const card = await pick('#card', true);
      if (!card || card === 'unsupported') throw new Error('Expected to hit the card padding');
      expect(card.snapshot.element).toBe('section');
      for (const field of [card.snapshot.text, card.snapshot.label]) {
        expect(field).toContain(
          'Account settings Review before saving Order AB12 Confirmed Public note'
        );
        expect(field).not.toMatch(
          /draft-(?:editor|inline|textarea)-text|form-option-text|(?:hidden|masked)-(?:note|mixed|draft)-text/u
        );
      }
      await remote.locator('#editor span').evaluate((element) => {
        element.textContent = 'updated-editor-text';
      });
      const confirmed = await pick('#card', true);
      if (!confirmed || confirmed === 'unsupported')
        throw new Error('Expected to hit the same card');
      expect(sameBrowserElement(card, confirmed)).toBe(true);
    } finally {
      await launched.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
test('Browser address fields only navigate to web addresses', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.goto(`${fixture.url}browser-input.html?expired-reconnect`);
    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    const body = page.locator('body');
    for (const [name, path] of [
      ['Address', 'toolbar'],
      ['Enter a web address', 'blank']
    ] as const) {
      const address = page.getByRole('combobox', { name, exact: true });
      await address.fill('? private words');
      await address.press('Enter');
      await expect(address).toHaveAttribute('aria-invalid', 'true');
      await expect(body).not.toHaveAttribute('data-navigated', /.+/u);
      await expect(address).toHaveAttribute('placeholder', 'Enter a web address');
      await address.fill(`internal-host/${path}?q=1#section`);
      await address.press('Enter');
      await expect(body).toHaveAttribute(
        'data-navigated',
        `https://internal-host/${path}?q=1#section`
      );
      await body.evaluate((element) => delete element.dataset.navigated);
    }
  } finally {
    await fixture.close();
  }
});
test('Ended browser offers only one primary action and waits for explicit tab restoration', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.goto(`${fixture.url}browser-input.html?ended&locale=zh-CN`);
    await expect(page.getByRole('alert')).toContainText('原浏览器会话已结束');
    const open = page.getByRole('button', { name: '打开新浏览器', exact: true });
    const restore = page.getByRole('button', { name: '重新打开最近的标签页', exact: true });
    for (const width of [800, 360]) {
      await page.setViewportSize({ width, height: 600 });
      await expect(restore).toBeInViewport();
      await expect(open).toHaveCount(0);
      await expect(restore.locator('svg')).toBeVisible();
      await expect(restore).toHaveClass(/mar-ui-button--primary/);
    }
    await expect(page.locator('body')).not.toHaveAttribute('data-restored-addresses');
    await restore.click();
    await expect(page.locator('body')).toHaveAttribute(
      'data-restored-addresses',
      /example\.test\/previous/
    );
  } finally {
    await fixture.close();
  }
});
test('Ended browser without recent web addresses still opens a blank browser', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.goto(`${fixture.url}browser-input.html?ended&no-recent`);
    const open = page.getByRole('button', { name: 'Open a new browser', exact: true });
    await expect(open.locator('svg')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reopen recent tabs' })).toHaveCount(0);
    await open.click();
    await expect(page.getByRole('tab', { name: 'Blank', exact: true })).toBeVisible();
    await expect(page.locator('body')).not.toHaveAttribute('data-restored-addresses');
  } finally {
    await fixture.close();
  }
});
test('One Reconnect click opens a usable browser when the last attachment is stale', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.goto(`${fixture.url}browser-input.html?expired-reconnect`);
    await expect(page.getByRole('button', { name: 'Reopen recent tabs' })).toHaveCount(0);
    const reconnect = page.getByRole('button', { name: 'Reconnect', exact: true });
    await reconnect.click();
    await expect(reconnect).toHaveCount(0);
    await expect(page.locator('body')).toHaveAttribute('data-reconnect-opens', '1');
    await expect(page.getByRole('tab', { name: 'Blank', exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Enter a web address' })).toBeEnabled();
    const restore = page.getByRole('button', { name: 'Reopen recent tabs', exact: true });
    await expect(page.locator('body')).not.toHaveAttribute('data-restored-addresses');
    await expect(restore.locator('svg')).toBeVisible();
    await restore.click();
    await expect(page.locator('body')).toHaveAttribute(
      'data-restored-addresses',
      JSON.stringify([
        `https://example.test/archive?padding=${'a'.repeat(1600)}&chapter=kept#section`,
        'https://example.test/previous'
      ])
    );
    await expect(restore).toHaveCount(0);
  } finally {
    await fixture.close();
  }
});
test('One Reconnect click rejoins a live browser without offering tab restoration', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html', {
    protocolSource: true
  });
  try {
    await page.goto(`${fixture.url}browser-input.html?live-reconnect`);
    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Previous page', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Untitled page', exact: true })).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-reconnect-opens', '1');
    await expect(page.getByRole('button', { name: 'Reopen recent tabs' })).toHaveCount(0);
    await expect(page.locator('body')).not.toHaveAttribute('data-restored-addresses');
  } finally {
    await fixture.close();
  }
});
test('Closing the last browser page requests Aside closure only after the page is gone', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  try {
    await page.goto(`${fixture.url}browser-input.html?close-pages`);
    const body = page.locator('body');
    for (const id of ['first', 'last']) {
      await page.getByRole('button', { name: `Close ${id}`, exact: true }).click();
      await expect(body).toHaveAttribute('data-close-page', id);
      await expect(body).not.toHaveAttribute('data-browser-closed', 'true');
      await page.evaluate(() => document.dispatchEvent(new Event('fixture-close-page')));
      await expect(page.getByRole('tab', { name: id, exact: true })).toHaveCount(0);
    }
    await expect(body).toHaveAttribute('data-browser-closed', 'true');
  } finally {
    await fixture.close();
  }
});
test('Browser page dialogs fit long prompts and file selection actions without horizontal scrolling', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  try {
    await page.goto(`${fixture.url}browser-input.html`);
    await expect(page.getByRole('button', { name: 'Browser commands' })).toBeVisible();
    const show = (snapshot: BrowserTabSnapshot) =>
      page.evaluate((detail) => {
        document.dispatchEvent(new CustomEvent('fixture-browser-snapshot', { detail }));
      }, snapshot);
    const message = `https://example.test/${'x'.repeat(450)}`;
    await show({
      tabs: [],
      viewVersion: 1,
      dialog: { id: 'prompt', type: 'prompt', message, defaultValue: 'Continue' }
    });
    const prompt = page.getByRole('dialog', { name: 'Page dialog' });
    await expect(prompt.getByText(message, { exact: true })).toBeVisible();
    await expect(prompt.getByRole('textbox')).toHaveValue('Continue');
    const checkLayout = async (name: string, action: string) => {
      const dialog = page.getByRole('dialog', { name });
      const body = dialog.locator('.mar-ui-dialog__body');
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 720 });
        await expect(dialog.getByRole('button', { name: action, exact: true })).toBeInViewport();
        expect.soft(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      }
    };
    await checkLayout('Page dialog', 'OK');
    await show({ tabs: [], viewVersion: 2, fileChooser: { id: 'files', multiple: true } });
    const picker = page.getByRole('button', { name: 'Choose files', exact: true });
    await expect(page.locator('input[type=file]')).toBeHidden();
    await expect(picker).toBeInViewport();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), picker.press('Enter')]);
    expect(chooser.isMultiple()).toBe(true);
    await chooser.setFiles([]);
    await expect(picker).toBeEnabled();
    await checkLayout('Choose files for this page', 'Cancel');
    const [retry] = await Promise.all([page.waitForEvent('filechooser'), picker.press('Enter')]);
    await retry.setFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('ok') });
    const confirm = page.getByRole('button', { name: 'Confirm upload' });
    await expect(confirm).toBeFocused();
    const sample = page.getByText('sample.txt', { exact: true });
    await expect(sample).toBeVisible();
    const [reselect] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Choose again' }).click()
    ]);
    await reselect.setFiles([]);
    await expect(sample).toBeVisible();
    await expect(page.locator('body')).not.toHaveAttribute('data-file-selection');
    await expect(confirm).toBeInViewport();
    await confirm.click();
    await expect(page.locator('body')).toHaveAttribute(
      'data-file-selection',
      JSON.stringify({ id: 'files', names: ['sample.txt'] })
    );
    await expect(confirm).toBeDisabled();
    await page.evaluate(() =>
      document.dispatchEvent(new CustomEvent('fixture-upload-offset', { detail: 1 }))
    );
    await expect(page.getByRole('progressbar')).toHaveAttribute('value', '50');
    await expect(page.getByText('1 B / 2 B')).toBeVisible();
    await page.keyboard.press('Escape');
    const dialog = page.getByRole('dialog', { name: 'Choose files for this page' });
    await expect(dialog.getByRole('status')).toHaveText('Canceling file selection…');
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
    await show({ tabs: [], viewVersion: 3 });
    await expect(dialog).toBeHidden();
  } finally {
    await fixture.close();
  }
});
test('Browser site mode submenu supports touch in a phone viewport', async ({ browser }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 740 }
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}browser-input.html?mode&locale=en-US`);
    await page.getByRole('button', { name: 'Browser commands' }).tap();
    await page.getByRole('menuitem', { name: 'Desktop site', exact: true }).tap();
    await page.getByRole('menuitemradio', { name: 'Mobile site' }).tap();
    await expect(page.locator('.mar-message-box')).toContainText('all current and future tabs');
    await page.locator('.mar-message-box').getByRole('button', { name: 'Switch' }).tap();
    await page.getByRole('button', { name: 'Browser commands' }).tap();
    await expect(page.getByRole('menuitem', { name: 'Mobile site', exact: true })).toBeInViewport();
  } finally {
    await context.close();
    await fixture.close();
  }
});
test('Browser site mode confirms the switch and reflects the Node selection', async ({
  page
}, testInfo) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  try {
    await page.setViewportSize({ width: 680, height: 640 });
    await page.goto(`${fixture.url}browser-input.html?mode&locale=zh-CN`);
    const trigger = page.getByRole('button', { name: '浏览器命令' });
    await trigger.click();
    const desktop = page.getByRole('menuitem', { name: '桌面版', exact: true });
    await desktop.press('ArrowRight');
    await expect(page.getByRole('menuitemradio', { name: '桌面版' })).toBeChecked();
    const mobile = page.getByRole('menuitemradio', { name: '移动版' });
    await page.mouse.move(1, 1);
    await page.screenshot({ path: testInfo.outputPath('site-menu.png'), animations: 'disabled' });
    await mobile.click();
    const box = page.locator('.mar-message-box');
    await expect(box).toContainText('未提交');
    await expect(box).toContainText('所有标签页');
    await expect(box).toContainText('避免重复提交');
    await page.screenshot({
      path: testInfo.outputPath('site-confirm.png'),
      animations: 'disabled'
    });
    await box.getByRole('button', { name: '取消' }).click();
    await trigger.click();
    await desktop.click();
    await expect(mobile).not.toBeChecked();
    await mobile.click();
    await box.getByRole('button', { name: '切换' }).click();
    await trigger.click();
    await page.getByRole('menuitem', { name: '移动版', exact: true }).click();
    await expect(mobile).toBeChecked();
    await page.screenshot({ path: testInfo.outputPath('site-mobile.png'), animations: 'disabled' });
  } finally {
    await fixture.close();
  }
});
test('Browser zoom is a single menu row that stays open while adjusting', async ({
  page
}, testInfo) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  try {
    await page.goto(`${fixture.url}browser-input.html?zoom&locale=zh-CN`);
    const trigger = page.getByRole('button', { name: '浏览器命令' });
    const menu = page.getByRole('menu', { name: '浏览器命令' });
    const row = menu.getByRole('group', { name: '缩放' });
    const controls = row.locator('.node-browser-zoom-controls');
    const zoomIn = row.getByRole('menuitem', { name: '放大网页' });
    const zoomOut = row.getByRole('menuitem', { name: '缩小网页' });
    const reset = (percent: number) =>
      row.getByRole('menuitem', { name: `重置缩放（${percent}%）` });
    await trigger.press('Enter');
    await expect(row.locator('[data-mar-icon="search"]')).toBeVisible();
    await expect(controls.getByRole('menuitem')).toHaveCount(3);
    await expect(controls).toHaveCSS('border-inline-start-width', '1px');
    await expect(reset(100)).toHaveCSS('border-inline-start-width', '1px');
    await expect(zoomIn).toHaveCSS('border-inline-start-width', '1px');
    await expect(zoomIn).toHaveCSS('margin-inline-start', '0px');
    await expect(reset(100)).toBeDisabled();
    await zoomOut.focus();
    await page.keyboard.press('ArrowDown');
    await expect(reset(100)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(zoomIn).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(reset(110)).toBeEnabled();
    await expect(zoomIn).toBeFocused();
    await reset(110).click();
    await expect(reset(100)).toBeDisabled();
    await expect(reset(100)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();

    await trigger.click();
    await zoomIn.click();
    await expect(reset(110)).toBeVisible();
    await page.mouse.move(0, 0);
    await menu.screenshot({
      path: testInfo.outputPath('browser-zoom-menu.png'),
      animations: 'disabled'
    });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await menu.screenshot({
      path: testInfo.outputPath('browser-zoom-menu-dark.png'),
      animations: 'disabled'
    });
    await reset(110).click();
    await page.mouse.move(0, 0);
    await expect(reset(100)).toBeDisabled();
    await menu.screenshot({
      path: testInfo.outputPath('browser-zoom-menu-dark-reset.png'),
      animations: 'disabled'
    });
    const narrow = { width: 390, height: 740 };
    await page.setViewportSize(narrow);
    await zoomOut.click();
    await expect(reset(90)).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(narrow.width);
  } finally {
    await fixture.close();
  }
});
test('Browser page keyboard mode sends Tab in both directions and Escape returns focus', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setContent('<input aria-label="First"><input aria-label="Second">');
    const first = remote.getByRole('textbox', { name: 'First' });
    const second = remote.getByRole('textbox', { name: 'Second' });
    await first.focus();
    const actions = await attach(page, remote, fixture.url);
    const keyboard = page.getByRole('button', { name: 'Page keyboard mode' });
    await keyboard.focus();
    await page.keyboard.press('Tab');
    expect(actions).toEqual([]);
    await keyboard.press('Enter');
    await expect(keyboard).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Tab');
    await expect(second).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(first).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(keyboard).toBeFocused();
    await expect(keyboard).toHaveAttribute('aria-pressed', 'false');
    expect(actions.filter((action) => action.type === 'key').map((action) => action.key)).toEqual([
      'Tab',
      'Tab',
      'Shift',
      'Tab',
      'Tab',
      'Shift'
    ]);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
test('Browser shows Agent activity without changing the viewport or blocking page commands', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  try {
    await page.goto(`${fixture.url}browser-input.html`);
    const viewport = page.locator('canvas');
    const size = await viewport.boundingBox();
    await page.evaluate(() => document.dispatchEvent(new Event('fixture-agent-activity')));
    await expect(page.getByText('Agent is using this browser')).toBeVisible();
    expect(await viewport.boundingBox()).toEqual(size);
    await page.evaluate(() => document.dispatchEvent(new Event('fixture-open-page')));
    await expect(page.locator('body')).toHaveAttribute('data-opened', 'https://example.test/');
    await expect(page.locator('body')).toHaveAttribute('data-consumed', 'true');
  } finally {
    await fixture.close();
  }
});
test('Browser sends wheel to its pointed scroller and coalesces a burst without dropping distance', async ({
  page,
  context
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/browser-input.html');
  const remote = await context.newPage();
  try {
    await remote.setViewportSize({ width: 800, height: 600 });
    await remote.setContent(
      `<style>body{margin:0;height:2000px} #pane{position:absolute;left:240px;top:60px;width:300px;height:230px;overflow:auto} #pane>div{height:3500px}</style><div id="pane"><div>Nested scroller</div></div>`
    );
    const actions = await attach(page, remote, fixture.url);
    const at = await canvasPoint(page, 300, 100);
    await page.locator('canvas').evaluate((canvas, point) => {
      for (let i = 0; i < 100; i++)
        canvas.dispatchEvent(new WheelEvent('wheel', { ...point, deltaY: 4, cancelable: true }));
    }, at);
    await expect.poll(() => remote.locator('#pane').evaluate((el) => el.scrollTop)).toBe(400);
    expect(await remote.evaluate(() => scrollY)).toBe(0);
    const wheels = actions.filter((action) => action.type === 'wheel');
    expect(wheels).toHaveLength(2);
    expect(wheels.reduce((sum, item) => sum + item.y, 0)).toBe(400);
  } finally {
    await remote.close();
    await fixture.close();
  }
});
