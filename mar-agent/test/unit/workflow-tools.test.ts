import { describe, expect, it } from 'vitest';
import { applyPatchToolDefinition } from '../../src/tools/local/apply-patch.js';
import { execToolDefinition, execWaitToolDefinition } from '../../src/tools/local/exec.js';
import { executeQuestion, questionToolDefinition } from '../../src/tools/agent/question.js';
import { AGENT_TOOL_HANDLERS, BUILTIN_TOOL_DEFINITIONS } from '../../src/tools/registry.js';

describe('workflow tools', () => {
  it('keeps child-session tools outside the Core tool registry', () => {
    const names = BUILTIN_TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('agent_'))).toEqual([]);
    for (const name of [
      'agent_start',
      'agent_wait',
      'agent_send',
      'agent_stop',
      'agent_list',
      'agent_view'
    ]) {
      expect(names).not.toContain(name);
      expect(AGENT_TOOL_HANDLERS.has(name)).toBe(false);
    }
  });

  it('documents the user-decision boundary and option presentation contract', () => {
    const { description, inputSchema } = questionToolDefinition;
    expect(description).toContain('user-owned decisions that materially change the result');
    expect(description).toContain(
      'cannot be inferred from the request, conversation, or relevant safe discovery'
    );
    expect(description).toContain('not a permission or approval tool');
    expect(inputSchema).toMatchObject({
      properties: {
        questions: {
          minItems: 1,
          maxItems: 3,
          items: {
            properties: {
              options: {
                minItems: 2,
                maxItems: 3,
                description: expect.stringMatching(
                  /recommended option first and identify it in its label or description/u
                )
              }
            }
          }
        }
      }
    });
  });

  it('documents model-visible execution and recovery behavior', () => {
    expect(execToolDefinition.description).toContain('bounded data.stdout and data.stderr');
    expect(execToolDefinition.description).toContain('Use data.processId with run_command_wait');
    expect(execWaitToolDefinition.allowedCallers).toEqual(['direct', 'programmatic']);
    expect(execWaitToolDefinition.codeModeExposure).toBeUndefined();
    expect(execWaitToolDefinition.description).toContain('does not stop the process');
    expect(execWaitToolDefinition.description).toContain('incremental data.stdout and data.stderr');
    expect(execWaitToolDefinition.description).toContain('Cannot start a process');
    expect(execToolDefinition.description).toContain('truncated');
    const patchDescription = applyPatchToolDefinition.description;
    expect(patchDescription).toContain('Split long or hard-to-review patches');
    expect(patchDescription).toContain('Oversized patches are rejected');
    expect(patchDescription).not.toContain('100 files');
    expect(patchDescription).not.toContain('4 MiB');
    expect(patchDescription).not.toMatch(/freeform|JSON input example|Promise/u);
    for (const syntax of [
      '*** Add File: <path>',
      '*** Update File: <path>',
      '*** Delete File: <path>',
      '*** Move to: <new path>',
      '@@ <change context>'
    ])
      expect(patchDescription).toContain(syntax);
    expect(patchDescription).toContain('Hunk conflicts identify the path and hunk');
    expect(applyPatchToolDefinition.description).toContain('MAR_AGENT_PATCH_PARTIAL');
  });

  it('rejects question options that are not structured choices', async () => {
    const context = {
      host: { requestUserInput: async () => ({ choice: 'A' }) },
      signal: new AbortController().signal,
      emit: async () => undefined
    } as never;
    await expect(
      executeQuestion(
        {
          questions: [{ id: 'choice', header: 'Choice', question: 'Choose', options: ['A'] }]
        },
        context
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
  });

  it('rejects blank nested question fields and non-string answers', async () => {
    const baseQuestion = {
      id: 'choice',
      header: 'Choice',
      question: 'Choose a mode.',
      options: [
        { label: 'A', description: 'Use A.' },
        { label: 'B', description: 'Use B.' }
      ]
    };
    const inputContext = {
      host: { requestUserInput: async () => ({ choice: undefined }) },
      signal: new AbortController().signal,
      emit: async () => undefined
    } as never;

    for (const question of [
      { ...baseQuestion, id: '   ' },
      { ...baseQuestion, header: '   ' },
      { ...baseQuestion, question: '\n\t' },
      {
        ...baseQuestion,
        options: [{ label: '   ', description: 'Use A.' }, baseQuestion.options[1]]
      },
      {
        ...baseQuestion,
        options: [{ label: 'A', description: '   ' }, baseQuestion.options[1]]
      }
    ])
      await expect(executeQuestion({ questions: [question] }, inputContext)).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_INPUT_INVALID'
      });

    await expect(
      executeQuestion({ questions: [baseQuestion] }, inputContext)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_USER_INPUT_INVALID' });
  });

  it('rejects question answers that do not match every requested id', async () => {
    const context = {
      host: { requestUserInput: async () => ({ unknown: 'A' }) },
      signal: new AbortController().signal,
      emit: async () => undefined
    } as never;
    await expect(
      executeQuestion(
        {
          questions: [
            {
              id: 'choice',
              header: 'Choice',
              question: 'Choose a mode.',
              options: [
                { label: 'A', description: 'Use A.' },
                { label: 'B', description: 'Use B.' }
              ]
            }
          ]
        },
        context
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_USER_INPUT_INVALID' });
  });
});
