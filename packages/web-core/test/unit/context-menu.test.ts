import { describe, expect, it } from 'vitest';
import { isSupportContextMenu, preventNativeContextMenu } from '../../src/util/context-menu.js';

const desktopWebKit = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko)';

describe('browser context-menu policy', () => {
  it.each([
    [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      true
    ],
    [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
      true
    ],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:159.0) Gecko/20100101 Firefox/159.0', true],
    ['Mozilla/5.0 (Android 15; Mobile; rv:159.0) Gecko/159.0 Firefox/159.0', true],
    [`${desktopWebKit} Version/18.1.99 Safari/605.1.15`, false],
    [`${desktopWebKit} Version/18.2 Safari/605.1.15`, true],
    [`${desktopWebKit} Version/18.10 Safari/605.1.15`, true],
    [`${desktopWebKit} Version/27.2 Safari/605.1.15`, true],
    [
      'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      true
    ],
    [`${desktopWebKit} CriOS/159.0.0.0 Mobile/15E148 Safari/605.1.15`, false],
    [`${desktopWebKit} Version/18.2 FxiOS/159.0 Mobile/15E148 Safari/605.1.15`, false],
    [`${desktopWebKit} OPT/5.1 Version/18.2 Mobile/15E148 Safari/605.1.15`, false],
    [`${desktopWebKit} Mobile/15E148`, false],
    ['Mozilla/5.0 (X11) Unknown/1.0', false]
  ])('classifies %s', (userAgent, supported) => {
    expect(isSupportContextMenu(userAgent)).toBe(supported);
  });

  it('synchronously cancels a usable event exactly once', () => {
    const event = new Event('contextmenu', { cancelable: true });
    expect(preventNativeContextMenu(event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(preventNativeContextMenu(event)).toBe(false);
  });

  it('does not report success for a noncancelable event', () => {
    const event = new Event('contextmenu');
    expect(preventNativeContextMenu(event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });
});
