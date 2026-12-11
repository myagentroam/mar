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

  it('extends a native prompt only when enabled and respects the requested reply format', () => {
    const base = 'Existing native instructions';
    const rendered = withIntelligentUi(base, true);
    expect(rendered).toContain(
      `${base}\n\nIn your final reply, follow any format the user requests.`
    );
    expect(rendered).toContain('`mermaid`');
    expect(rendered).toContain('`math`');
    expect(withIntelligentUi(base, false)).toBe(base);
    expect(withIntelligentUi(undefined, undefined)).toBeUndefined();
  });
});
