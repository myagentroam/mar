import { expect, test as base } from '@playwright/test';
import type { ConversationSegment } from '../../../packages/protocol/src/index.js';
import {
  createReleaseSmokeFixture,
  responseJson,
  type ReleaseSmokeFixture
} from './release-smoke-fixture.js';

// Both suites use the same isolated compiled-product fixture and first-turn check.
export const test = base.extend<{ smoke: ReleaseSmokeFixture }>({
  smoke: async ({ baseURL }, use) => {
    const fixture = await createReleaseSmokeFixture(baseURL!);
    try {
      await use(fixture);
    } finally {
      await fixture.close();
    }
  }
});

export async function startWorkspaceRun(
  smoke: ReleaseSmokeFixture,
  { nodeId, workspaceId, modelId }: { nodeId: string; workspaceId: string; modelId: string }
) {
  const started = await smoke.write<{ session: { id: string }; run: { id: string } }>(
    '/api/agent-sessions/start',
    {
      nodeId,
      workspaceId,
      runner: 'mar-agent',
      cwd: smoke.workspace,
      clientMessageId: 'release-smoke-start',
      content: 'Reply briefly.',
      modelId,
      effort: 'high',
      access: 'full-access'
    },
    201
  );
  const sessionPath = `/api/agent-sessions/${started.session.id}`;
  const scope = { nodeId, sessionPath };
  await expectWorkspaceRun(smoke, scope, started.run.id);
  await expect
    .poll(
      async () =>
        JSON.stringify(
          await responseJson(
            await smoke.api.get(`${sessionPath}/turns?nodeId=${nodeId}&unit=SEGMENT`)
          )
        ),
      { timeout: 30_000 }
    )
    .toContain('Hosted conversation');
  return { sessionPath, runId: started.run.id };
}

export async function expectWorkspaceRun(
  smoke: ReleaseSmokeFixture,
  { nodeId, sessionPath }: { nodeId: string; sessionPath: string },
  runId: string
) {
  await expect
    .poll(
      async () =>
        (
          await responseJson<{ segments: ConversationSegment[] }>(
            await smoke.api.get(`${sessionPath}/turns?nodeId=${nodeId}&unit=SEGMENT`)
          )
        ).segments.find((segment) => segment.runId === runId)?.status,
      { timeout: 30_000 }
    )
    .toBe('SUCCEEDED');
}
