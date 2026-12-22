import type { ExecutionPresentation } from '@myagentroam/protocol';

/** Execution metadata is independent of the public output body and its budget. */
export function shellExecution(inputTruncated = false) {
  const toolPresentation: ExecutionPresentation = {
    kind: 'EXECUTION',
    execution: {
      kind: 'SHELL',
      ...(inputTruncated ? { truncation: { input: true } } : {})
    }
  };
  return { toolPresentation, inputPresentation: { language: 'bash' } };
}
