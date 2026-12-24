import { it, expect } from 'vitest';
import { operatorCommandSchema } from '../../src/workbench-operator.js';
it('accepts at most one screenshot region and only finite positive dimensions', () => {
  for (const area of [{}, { selector: '.composer' }, { ref: 'e1' }, { clip: [-20, 2.5, 40, 30] }]) {
    const command = { action: 'screenshot', ...area };
    expect(operatorCommandSchema.parse(command)).toEqual(command);
  }
  for (const area of [
    { ref: 'e1', selector: 'main' },
    { selector: 'main', clip: [0, 0, 1, 1] },
    { ref: 'e1', clip: [0, 0, 1, 1] },
    { clip: [1, 2, 3] },
    { clip: [0, 0, 0, 20] },
    { clip: [0, 0, 2, Infinity] },
    { clip: [0, 0, 2, -2] }
  ])
    expect(operatorCommandSchema.safeParse({ action: 'screenshot', ...area }).success).toBe(false);
});
