import { AgentError } from '../../error.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';
import { textToolInputError } from '../shared/text-input.js';
import { readCodeSource, replaceHeredocs } from './heredoc.js';

export interface CodeProgram {
  code: string;
  hasHeredocs?: boolean;
}

/** Validate the submitted cell before registration. Keep the original for events and input limits. */
export function parseCodeInput(value: unknown) {
  const source =
    typeof value === 'string'
      ? value
      : value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.keys(value).length === 1 &&
          'code' in value
        ? value.code
        : undefined;
  if (typeof source !== 'string') throw textToolInputError('code', value);
  if (!source.trim() || Buffer.byteLength(source) > limits.codeMaxInputBytes)
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      'Code must be a nonempty bounded JavaScript string.'
    );

  const { options, optionsError, blocks, error } = readCodeSource(source);
  if (optionsError)
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Code Exec options must be valid JSON.');
  if (error)
    throw new AgentError(
      error.kind === 'syntax' ? 'MAR_AGENT_CODE_SYNTAX_ERROR' : 'MAR_AGENT_TOOL_INPUT_INVALID',
      error.message
    );
  const program: CodeProgram = { code: source };
  if (blocks.length) {
    // state restores function source, not closures. A quoted literal travels with its function;
    // never splice raw text or depend on a cell-local lookup table. Preserve subsequent lines.
    program.hasHeredocs = true;
    program.code = replaceHeredocs(source, blocks, ({ start, end, body }) => {
      const literal = JSON.stringify(body)
        .replaceAll('\u2028', '\\u2028')
        .replaceAll('\u2029', '\\u2029');
      // Keep the physical lines inside the literal. Padding after it would insert
      // a JS line terminator between the string token and its same-line suffix.
      const lines = source.slice(start, end).match(/\r\n|[\r\n\u2028\u2029]/gu)!.length;
      return literal.slice(0, -1) + '\\\n'.repeat(lines) + '"';
    });
  }
  return { source, options, program };
}
