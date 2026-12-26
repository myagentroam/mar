import { NodeRuntimeState } from '../../../src/runtime-state.js';
import { type RunnerName } from '@myagentroam/protocol';

export function fixture(runner: RunnerName = 'codex') {
  let now = 100;
  const runtime = new NodeRuntimeState(
    () => 'node-1',
    (id) =>
      id === 'workspace-1'
        ? {
            id,
            path: '/workspace',
            kind: 'DIRECTORY',
            gitSummary: null,
            createdAt: 1,
            updatedAt: 1
          }
        : undefined,
    () => now++
  );
  const session = runtime.createAgentSession({
    workspaceId: 'workspace-1',
    runner,
    cwd: '/workspace'
  });
  return {
    runtime,
    session,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

export function prepared(runId: string, sessionId: string) {
  return {
    runId,
    sessionId,
    workspaceId: 'workspace-1',
    executionContext: { runner: 'codex' as const },
    input: 'message',
    attachments: [],
    attachmentPaths: [],
    cwd: '/workspace',
    externalSessionId: 'thread-1',
    modelId: null,
    effort: null,
    access: null,
    collaborationMode: 'default' as const,
    secretEnvironment: {}
  };
}
