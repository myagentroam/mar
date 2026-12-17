import { describe, expect, it } from 'vitest';
import { personalAgentBindingSchema, personalAgentChangeSchema } from '../../src/index.js';

describe('Personal Agent binding preference protocol', () => {
  it('keeps legacy binding writes valid and defaults older responses to off', () => {
    const change = { revision: 4, target: null };
    expect(personalAgentChangeSchema.parse(change)).toEqual(change);
    const binding = personalAgentBindingSchema.parse({ revision: 4, bound: false, item: null });
    expect(binding).toEqual({
      revision: 4,
      autoHandle: false,
      autoRevision: 0,
      bound: false,
      item: null
    });
    const partialLegacyBinding = personalAgentBindingSchema.parse({
      revision: 4,
      autoHandle: true,
      bound: false,
      item: null
    });
    expect(partialLegacyBinding).toMatchObject({ autoHandle: true, autoRevision: 0 });
  });

  it('requires the preference value and its independent revision together', () => {
    const target = { revision: 4, target: null };
    expect(personalAgentChangeSchema.safeParse({ ...target, autoHandle: true }).success).toBe(
      false
    );
    expect(
      personalAgentChangeSchema.parse({ ...target, autoHandle: true, autoRevision: 2 })
    ).toEqual({ ...target, autoHandle: true, autoRevision: 2 });
  });
});
