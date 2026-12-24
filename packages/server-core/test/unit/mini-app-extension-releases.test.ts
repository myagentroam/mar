import { expect, it } from 'vitest';
import { protectedExtensionSnapshots } from '../../src/mini-apps/mini-app-snapshot-repository.js';

it('protects the four newest superseded releases alongside the live pointer, excluding drafts', () => {
  const rows = [3, null, 7, 1, 4, null, 2, 5, 6].map((n, i) => ({
    id: String(n ?? `draft-${i}`),
    extension_generation: n
  }));
  expect([...protectedExtensionSnapshots(rows)]).toEqual(['7', '6', '5', '4']);
});
