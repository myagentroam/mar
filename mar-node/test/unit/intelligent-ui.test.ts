import { describe, expect, it } from 'vitest';
import { preparedExecutionSchema } from '@myagentroam/protocol';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';
import { withIntelligentUi } from '../../src/runner/intelligent-ui.js';

describe('Intelligent UI prompt extension', () => {
  it.each(['session.start', 'session.message', 'conversation.hosted.message'])(
    'only projects the Server decision for %s',
    (operation) => {
      const body = { __intelligentUi: true, content: 'unchanged' };
      expect(projectPreparedExecution(operation, body, undefined, undefined)).toEqual({
        content: 'unchanged'
      });
      for (const enabled of [true, false]) {
        const prepared = preparedExecutionSchema.parse({
          dispatchHints: { intelligentUi: enabled }
        });
        expect(projectPreparedExecution(operation, body, prepared, undefined)).toEqual({
          __intelligentUi: enabled,
          content: 'unchanged'
        });
      }
      expect(
        preparedExecutionSchema.safeParse({ dispatchHints: { intelligentUi: 'yes' } }).success
      ).toBe(false);
    }
  );

  it('does not project guidance for commands, Watch or agent-network callers', () => {
    for (const operation of [
      'session.command.execute',
      'conversation.hosted.watch',
      'agent.network'
    ]) {
      const input = projectPreparedExecution(
        operation,
        { __intelligentUi: true },
        { dispatchHints: { intelligentUi: true } },
        undefined
      );
      expect(input).not.toHaveProperty('__intelligentUi');
    }
  });

  it('adds the inline presentation default after native instructions only when enabled', () => {
    const base = 'Existing native instructions';
    const rendered = withIntelligentUi(base, true);
    expect(rendered.split('\n\n').slice(0, 2)).toEqual([
      base,
      "Follow the user's explicit format and delivery requests and any applicable project requirements. Otherwise, use Intelligent UI by default: present results directly in the reply using the simplest format that meets the task. Use inline previews and interactive visuals when they make the result easier to understand or use. Avoid creating separate artifacts solely for presentation."
    ]);
    expect(rendered).toContain('`mermaid` diagrams over tables');
    expect(rendered).toContain('Tables for exact values or side-by-side comparisons');
    expect(rendered).toContain('`math` fences for equations and derivations');
    expect(rendered).toContain(
      'Use `ui4a/tsx` fences for interactive visuals and local calculations. Use standard React with UI4A components or native HTML/SVG elements, whichever you are more familiar with.'
    );
    expect(rendered).toContain('Keep TSX concise and show meaningful content early.');
    expect(rendered).toContain('Import what you use');
    expect(rendered).toContain('export default function App()');
    expect(rendered).toContain('Plain `tsx` and `jsx` fences only show source code.');
    expect(rendered).toContain('Check that the text and calculation agree');
    expect(rendered).toContain('Use the built-in theme');
    expect(rendered).toContain(
      'Use syntax you already know; do not research syntax solely for presentation.'
    );
    expect(rendered).toContain('If unsure, simplify unless the user requested a specific format.');
    expect(withIntelligentUi(base, false)).toBe(base);
    expect(withIntelligentUi(undefined, undefined)).toBeUndefined();
  });
});
