import { AgentError } from '../../error.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';
import { textToolInputError } from '../shared/text-input.js';
import { readCodePreamble } from './heredoc.js';

export interface CodeProgram {
  code: string;
  raw?: Record<string, string>;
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

  const { optionsText, region } = readCodePreamble(source);
  let options: unknown = {};
  if (optionsText !== undefined) {
    try {
      options = JSON.parse(optionsText);
    } catch {
      throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Code Exec options must be valid JSON.');
    }
  }
  if (region && 'error' in region)
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', region.error);
  const program: CodeProgram = { code: source };
  if (region) {
    // Preserve compiler locations without compiling the literal text as JavaScript.
    const prefix = source.slice(0, region.end).replace(/[^\r\n\u2028\u2029]+/gu, ' ');
    program.code = prefix + source.slice(region.end);
    program.raw = region.raw;
  }
  return { source, options, program };
}
