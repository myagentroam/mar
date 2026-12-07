import { ComputerUseError, type ComputerUseInput } from './contracts.js';

/**
 * The single request gate shared by the MCP tool and the remote CLI pipe.
 *
 * Both entries validate the same closed shape here, so neither can drift into a
 * second policy. The transport and CLI framing never parse this, and no other
 * module accepts a partially-validated request.
 */

export const DEFAULT_TIMEOUT_MS = 30_000;
/** The Driver's own accepted script budget; the product matches it exactly. */
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_YIELD_MS = 1_000;
export const MAX_YIELD_MS = 30_000;

/**
 * The script source limit is MAR's own transport bound, measured in UTF-8 bytes.
 *
 * Both entries carry the JSON envelope around the source, so only the source
 * itself is charged: escaping quotes, Unicode separators and newlines does not
 * shrink the usable script. The published schema advertises this same number so
 * a request is never accepted here and then rejected as oversized downstream.
 */
export const MAX_SCRIPT_BYTES = 64 * 1024;

const INPUT_KEYS = new Set(['code', 'timeoutMs', 'yieldMs']);

export function parseComputerUseInput(value: unknown): ComputerUseInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw invalid('A Computer Use request must be an object with `code`.');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!INPUT_KEYS.has(key))
      throw invalid(
        `\`${key}\` is not part of the Computer Use request; pass all desktop work in \`code\`.`
      );
  const code = record['code'];
  if (typeof code !== 'string' || code.trim().length === 0)
    throw invalid('`code` must be a non-empty JavaScript async function body.');
  if (Buffer.byteLength(code, 'utf8') > MAX_SCRIPT_BYTES)
    throw invalid(
      `\`code\` exceeds the ${MAX_SCRIPT_BYTES} byte Computer Use script limit. Split the work into several calls.`
    );
  return {
    code,
    timeoutMs: integer(
      record['timeoutMs'],
      DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
      'timeoutMs',
      MIN_TIMEOUT_MS
    ),
    ...(record['yieldMs'] === undefined || record['yieldMs'] === null
      ? {}
      : { yieldMs: integer(record['yieldMs'], DEFAULT_YIELD_MS, MAX_YIELD_MS, 'yieldMs', 0) })
  };
}

function integer(value: unknown, fallback: number, max: number, name: string, minimum = 1): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > max)
    throw invalid(`\`${name}\` must be an integer between ${minimum} and ${max}.`);
  return value;
}

function invalid(message: string): ComputerUseError {
  return new ComputerUseError('COMPUTER_INPUT_INVALID', message);
}
