import { describe, expect, it } from 'vitest';
import {
  captureCompactWorldBoundary,
  projectCompactWorldTail,
  retainCompactWorldTail
} from '../../src/runtime/compaction/world-tail.js';
import type { ContextualWorldState } from '../../src/runtime/context/world-state.js';

describe('Compact world tail', () => {
  it('uses delivery identity to distinguish revisions at the same message anchor', () => {
    const world: ContextualWorldState = {
      generation: 'current',
      initialized: true,
      instructionSnapshot: undefined,
      resourceSnapshot: undefined,
      entries: [
        { index: 2, kind: 'provided-context', content: 'older', deliveryId: 'older' },
        { index: 3, kind: 'provided-context', content: 'original', deliveryId: 'original' },
        { index: 3, kind: 'instructions', content: 'current instructions' }
      ]
    };
    const boundary = captureCompactWorldBoundary(world, 3);
    const latest: ContextualWorldState = {
      ...world,
      entries: [
        ...world.entries,
        { index: 3, kind: 'provided-context', content: 'new revision', deliveryId: 'revision' },
        { index: 4, kind: 'loaded-skill', content: 'later Skill', deliveryId: 'skill' }
      ]
    };
    const tail = retainCompactWorldTail(latest, 3, boundary, (index) => index - 1);
    expect(tail).toEqual({
      generation: 'current',
      entries: [
        { deliveryId: 'revision', index: 2 },
        { deliveryId: 'skill', index: 3 }
      ]
    });
    expect(
      projectCompactWorldTail(latest, tail).map(({ index, content }) => [index, content])
    ).toEqual([
      [2, 'new revision'],
      [3, 'later Skill']
    ]);
    expect(projectCompactWorldTail({ ...latest, generation: 'other' }, tail)).toEqual([]);
  });
});
