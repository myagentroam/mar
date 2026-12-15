import { truncateModelText } from '../runtime/token-budget.js';

export interface RetainedSessionResources {
  codeCells?: import('../host/contracts.js').HostSessionResourceSnapshot['codeCells'];
  idleTtlMs?: number;
  processes: readonly {
    processId: string;
    status: 'running' | 'completed' | 'cancelled';
    command: string;
    cwd: string;
  }[];
  extensions?: readonly string[];
}

function resourcePreview(value: string, head: number, tail: number): string {
  const characters = [...value];
  if (characters.length <= head + tail + 1) return value;
  return `${characters.slice(0, head).join('')}…${characters.slice(-tail).join('')}`;
}

function singleLineResourcePreview(value: string, head: number, tail: number): string {
  if (!/[\r\n\u2028\u2029]/.test(value)) return resourcePreview(value, head, tail);
  // Preserve line breaks as data: a shell command separator is not a space.
  const escaped = JSON.stringify(value).replace(/[\u2028\u2029]/g, (separator) =>
    separator === '\u2028' ? '\\u2028' : '\\u2029'
  );
  return `"${resourcePreview(escaped.slice(1, -1), head - 1, tail - 1)}"`;
}

function cwdPreview(cwd: string): string {
  // Keep more of the path suffix: sibling worktrees can have the same root and basename.
  return singleLineResourcePreview(cwd, 48, 79);
}

export function retainedSessionResourcesSnapshot(
  input: RetainedSessionResources
): string | undefined {
  if (input.processes.length === 0 && !input.extensions?.length && !input.codeCells?.length)
    return undefined;
  const processes = [...input.processes].sort((left, right) =>
    left.processId.localeCompare(right.processId)
  );
  const cwd = processes[0]?.cwd;
  const sharedCwd =
    cwd !== undefined && processes.length > 1 && processes.every((process) => process.cwd === cwd)
      ? cwdPreview(cwd)
      : undefined;
  return [
    '# Retained Session resources',
    'Reuse existing IDs instead of starting duplicates. Terminal entries need no cleanup; retrieve missing output before eviction.',
    ...(input.codeCells?.length
      ? [
          'Code Mode cells (run_code_wait):',
          ...input.codeCells.map((cell) => `- cellId: ${cell.cellId}; status: ${cell.status}`)
        ]
      : []),
    input.idleTtlMs === undefined
      ? ''
      : `Unclaimed resources are retained for up to ${input.idleTtlMs} ms after the Session becomes idle.`,
    processes.length === 0
      ? ''
      : [
          `Managed processes (run_command_wait${sharedCwd === undefined ? '' : `; shared cwd: ${sharedCwd}`}):`,
          ...processes.map((process) => {
            const directory = sharedCwd === undefined ? `; cwd: ${cwdPreview(process.cwd)}` : '';
            const command =
              process.status === 'running'
                ? truncateModelText(process.command, 128, 'resource command').content
                : singleLineResourcePreview(process.command, 96, 31);
            return `- processId: ${process.processId}; status: ${process.status}${directory}; command: ${command}`;
          })
        ].join('\n'),
    ...(input.extensions ?? [])
  ]
    .filter(Boolean)
    .join('\n');
}
