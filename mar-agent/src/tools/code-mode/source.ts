import { codeInputSource } from '../shared/code-input.js';
import { AgentError } from '../../error.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';
import { textToolInputError } from '../shared/text-input.js';
import { readCodeSource } from './heredoc.js';

export interface CodeProgram {
  code: string;
  hasHeredocs?: boolean;
}

/** Validate the submitted cell before registration. Keep the original for events and input limits. */
export function parseCodeInput(value: unknown) {
  const source = codeInputSource(value);
  if (typeof source !== 'string') throw textToolInputError('code', value);
  if (!source.trim() || Buffer.byteLength(source) > limits.codeMaxInputBytes)
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      'Code must be a nonempty bounded JavaScript string.'
    );

  const { options, optionsError, heredocs, heredocRanges, error } = readCodeSource(source);
  if (optionsError)
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Code Mode options must be valid JSON.');
  if (error)
    throw new AgentError(
      error.kind === 'syntax' ? 'MAR_AGENT_CODE_SYNTAX_ERROR' : 'MAR_AGENT_TOOL_INPUT_INVALID',
      error.message
    );
  const program: CodeProgram = { code: source };
  if (heredocs) program.hasHeredocs = true;
  return { source, options, program, heredocRanges };
}
