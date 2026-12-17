import { describe, expect, it } from 'vitest';
import {
  createLongTextAttachment,
  isLongComposerPaste
} from '../../src/service/composer-paste-service.js';

describe('Web Composer Paste', () => {
  it('Converts a single paste at 3,000 characters or more', () => {
    expect(isLongComposerPaste('x'.repeat(2_999))).toBe(false);
    expect(isLongComposerPaste('x'.repeat(3_000))).toBe(true);
    expect(isLongComposerPaste('x'.repeat(3_001))).toBe(true);
  });

  it('Keeps short multiline text inline regardless of line endings', () => {
    for (const separator of ['\n', '\r\n', '\r']) {
      expect(isLongComposerPaste('line'.concat(separator).repeat(100))).toBe(false);
    }
  });

  it('Creates a timestamped UTF-8 TXT attachment from long text', async () => {
    const attachment = createLongTextAttachment('long text', new Date(2026, 7, 27, 9, 8, 7));

    expect(attachment.name).toBe('pasted-text-20260827-090807.txt');
    expect(attachment.type).toBe('text/plain;charset=utf-8');
    expect(await attachment.text()).toBe('long text');
  });
});
