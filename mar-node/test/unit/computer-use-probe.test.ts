import { describe, expect, it } from 'vitest';
import { captureAvailable, inputAvailable } from '../../src/computer-use/cua-adapter.js';

/**
 * The support probe is the only place a desktop becomes bindable, so each
 * platform's mapping is pinned to the Driver's real `check_permissions`
 * payload. A successful call alone never proves capture or input.
 */

describe('Computer Use support mapping', () => {
  it('maps the exact Windows 0.73.3 payload to input and capture', () => {
    const report = {
      elevated: false,
      integrity_level: 'medium',
      integrity_level_rid: 'S-1-16-8192',
      uia: true,
      post_message: true
    };
    expect(inputAvailable('windows', report)).toBe(true);
    expect(captureAvailable('windows', report)).toBe(true);
    // Without post_message the desktop answers but cannot receive input.
    expect(inputAvailable('windows', { ...report, post_message: false })).toBe(false);
    expect(inputAvailable('windows', undefined)).toBe(false);
  });

  it('requires an actual Linux display instead of trusting the call', () => {
    expect(inputAvailable('linux', { atspi: true, x11: false, xsend_event: false })).toBe(false);
    expect(captureAvailable('linux', { atspi: true, x11: false })).toBe(false);
    expect(inputAvailable('linux', { x11: true })).toBe(true);
    expect(captureAvailable('linux', { x11: true })).toBe(true);
    // A Wayland display that exists but was not opted into is not usable.
    expect(inputAvailable('linux', { wayland: true })).toBe(false);
    expect(captureAvailable('linux', { wayland: true })).toBe(false);
    expect(inputAvailable('linux', { wayland: true, wayland_enabled: false })).toBe(false);
    expect(inputAvailable('linux', { wayland: true, wayland_enabled: true })).toBe(true);
    expect(captureAvailable('linux', { wayland: true, wayland_enabled: true })).toBe(true);
  });

  it('separates macOS screen recording from Accessibility input', () => {
    expect(captureAvailable('macos', { accessibility: false, screen_recording: true })).toBe(true);
    expect(inputAvailable('macos', { accessibility: false, screen_recording: true })).toBe(false);
    expect(captureAvailable('macos', { accessibility: true, screen_recording: false })).toBe(false);
    expect(inputAvailable('macos', { accessibility: true, screen_recording: false })).toBe(true);
  });
});
