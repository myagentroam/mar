import { describe, expect, it } from 'vitest';
import { preparedExecutionSchema } from '@myagentroam/protocol';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';
import { intelligentUiReplyGuidance, withIntelligentUi } from '../../src/runner/intelligent-ui.js';

describe('Intelligent UI prompt extension', () => {
  const guidance = intelligentUiReplyGuidance.replace(/\s+/g, ' ');

  it.each(['session.start', 'session.message', 'conversation.runtime.message'])(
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
      'conversation.runtime.watch',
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

  it('only appends the presentation guidance when explicitly enabled', () => {
    const base = 'Existing native instructions';
    expect(withIntelligentUi(base, true)).toBe(`${base}\n\n${intelligentUiReplyGuidance}`);
    expect(withIntelligentUi(undefined, true)).toBe(intelligentUiReplyGuidance);
    expect(withIntelligentUi('', true)).toBe(intelligentUiReplyGuidance);
    expect(withIntelligentUi(base, false)).toBe(base);
    expect(withIntelligentUi(base, 'true')).toBe(base);
    expect(withIntelligentUi(undefined, undefined)).toBeUndefined();
  });

  it('prioritizes the requested deliverable and keeps the main point clear without interaction', () => {
    expect(guidance).toMatch(/^Follow the user's format, delivery and project requirements\./);
    expect(guidance).toContain('Present results inline');
    expect(guidance).toContain('Avoid separate artifacts solely for presentation');
    expect(guidance).toContain('Keep the main point clear without requiring interaction');
    expect(guidance).toContain('Distinguish facts from assumptions');
    expect(guidance).toContain(
      'Use familiar syntax rather than researching it solely for presentation'
    );
  });

  it('matches answer length and presentation to user needs', () => {
    expect(guidance).toContain('For simple questions, a few sentences usually suffice');
    expect(guidance).toContain('On follow-ups, focus on what changed');
    expect(guidance).toContain('Explain each point once');
    expect(guidance).toContain('Do not turn ordinary conversations into lengthy reports');
    expect(guidance).toContain('Stop when the question is answered');
    expect(guidance).not.toContain('Prefer text');
    expect(guidance).toContain(
      'Proactively choose the format that makes the answer easiest to understand and use'
    );
    expect(guidance).toContain('Prose for simple answers');
    expect(guidance).toContain('Tables for structured information, exact values and comparisons');
    expect(guidance).toContain('Mermaid for architecture, workflows, sequences');
    expect(guidance).toContain('Charts or SVG for trends, distributions, proportions');
    expect(guidance).toContain('Interactive previews for exploration, simulation');
    expect(guidance).toContain(
      'Use visuals to replace lengthy descriptions, not to duplicate information or add unnecessary content'
    );
    expect(guidance).toContain(
      'Avoid decorative visuals, unnecessary interaction and ASCII diagrams when graphical rendering is available'
    );
  });

  it('describes the Markdown and interactive preview contracts', () => {
    expect(guidance).toContain('`mermaid` fences for diagrams');
    expect(guidance).toContain('Only `math` fences render LaTeX');
    expect(guidance).toContain('Write simple inline expressions as plain text');
    expect(guidance).toContain('```ui4a/tsx on its own line');
    expect(guidance).toContain('Plain `tsx` and `jsx` fences display source code');
    expect(guidance).toContain(
      'Import what you use and default-export a self-contained React component'
    );
    expect(guidance).toContain(
      'Native HTML/SVG, `react`, `recharts`, `$ui4a/ui` and `$ui4a/ui/charts`'
    );
    expect(guidance).toContain('Prefer themed chart components');
    expect(guidance).toContain('Keep state local and styling minimal');
    expect(guidance).toContain('Use the built-in theme for diagrams and previews');
    expect(guidance).toContain('Avoid hard-coded colors and theme overrides');
    expect(guidance).toContain(':::accent, :::success, :::warning, :::danger or :::muted');
    expect(guidance).toContain('Inherit fonts and colors');
    expect(guidance).toContain('currentColor');
    expect(guidance).toContain('var(--series-1) through var(--series-6)');
    expect(guidance).toContain('Keep explanations and calculations consistent as inputs change');
  });
});
