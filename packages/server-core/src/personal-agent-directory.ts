import { runnerNameSchema, type PersonalAgentCommand } from '@myagentroam/protocol';
import { z } from 'zod';

type RecentCommand = Extract<PersonalAgentCommand, { action: 'recent' }>;

interface DirectorySource {
  nodes(userId: number): Promise<readonly { id: string; name: string; connected: boolean }[]>;
  workspaces(
    userId: number,
    nodeId: string
  ): Promise<readonly { id: string; displayName?: string }[]>;
}

type WorkCall = (
  nodeId: string,
  workspaceId: string
) => (operation: string, data: Record<string, unknown>) => Promise<unknown>;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const MAX_CONCURRENT_REQUESTS = 6;
// Leave room for the partial response inside the 15-second PA control request.
export const PERSONAL_AGENT_DIRECTORY_TIMEOUT_MS = 12_000;

const nodeDirectoryResponseSchema = z.object({
  view: z.literal('personal-agent-directory'),
  sort: z.literal('activity'),
  workspaceId: z.string().min(1).max(128),
  sessions: z
    .array(
      z.object({
        sessionId: z.string().min(1).max(256),
        title: z.string().min(1).max(160),
        runner: runnerNameSchema,
        lastActivityAt: z.number().refine(Number.isInteger).nonnegative()
      })
    )
    .max(MAX_LIMIT),
  truncated: z.boolean()
});

type NodeDirectoryResponse = z.infer<typeof nodeDirectoryResponseSchema>;
type Target = {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly connected: boolean;
  readonly workspaceId: string;
  readonly workspaceName: string;
};

/** Reads authorized Workspace projections through the existing relay and merges by activity. */
export async function listPersonalAgentSessions(
  userId: number,
  command: RecentCommand,
  directory: DirectorySource,
  workCall: WorkCall
) {
  const limit = command.limit ?? DEFAULT_LIMIT;
  const deadline = Date.now() + PERSONAL_AGENT_DIRECTORY_TIMEOUT_MS;
  const nodeReads = await mapBounded([userId], deadline, () => directory.nodes(userId));
  const nodes = nodeReads.values[0];
  if (nodes === undefined)
    throw new Error(
      nodeReads.timedOut
        ? 'PERSONAL_AGENT_DIRECTORY_TIMEOUT'
        : 'PERSONAL_AGENT_DIRECTORY_UNAVAILABLE'
    );

  const workspaceReads = await mapBounded(nodes, deadline, async (node) => {
    const workspaces = await directory.workspaces(userId, node.id);
    return workspaces.map((workspace) => ({
      nodeId: node.id,
      nodeName: node.name || node.id,
      connected: node.connected,
      workspaceId: workspace.id,
      workspaceName: workspace.displayName || workspace.id
    }));
  });

  let incompleteSources = 0;
  let timedOut = workspaceReads.timedOut;
  const targets: Target[] = [];
  for (const group of workspaceReads.values) {
    if (group === undefined) {
      incompleteSources++;
      continue;
    }
    for (const target of group) {
      if (!target.connected) incompleteSources++;
      else targets.push(target);
    }
  }

  const reads = await mapBounded(targets, deadline, async (target) => {
    const raw = await workCall(target.nodeId, target.workspaceId)('session.list', {
      view: 'personal-agent-directory',
      sessionGroup: 'MAIN',
      registeredOnly: true,
      ...(command.query === undefined ? {} : { query: command.query }),
      limit
    });
    if (
      typeof raw !== 'object' ||
      raw === null ||
      !('view' in raw) ||
      raw.view !== 'personal-agent-directory'
    )
      return 'unsupported' as const;
    const parsed = nodeDirectoryResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.workspaceId !== target.workspaceId) return undefined;
    return parsed.data;
  });
  timedOut ||= reads.timedOut;

  const sessions: {
    nodeId: string;
    nodeName: string;
    workspaceId: string;
    workspaceName: string;
    sessionId: string;
    title: string;
    runner: NodeDirectoryResponse['sessions'][number]['runner'];
    lastActivityAt: number;
  }[] = [];
  let successfulReads = 0;
  let sourceTruncated = false;
  for (let index = 0; index < reads.values.length; index++) {
    const read = reads.values[index];
    if (read === undefined || read === 'unsupported') {
      incompleteSources++;
      continue;
    }
    successfulReads++;
    sourceTruncated ||= read.truncated;
    const target = targets[index]!;
    for (const session of read.sessions)
      sessions.push({
        nodeId: target.nodeId,
        nodeName: target.nodeName,
        workspaceId: target.workspaceId,
        workspaceName: target.workspaceName,
        ...session
      });
  }

  if (successfulReads === 0 && incompleteSources > 0)
    throw new Error(
      timedOut ? 'PERSONAL_AGENT_DIRECTORY_TIMEOUT' : 'PERSONAL_AGENT_DIRECTORY_UNAVAILABLE'
    );

  sessions.sort(
    (left, right) =>
      right.lastActivityAt - left.lastActivityAt ||
      compareText(left.nodeId, right.nodeId) ||
      compareText(left.workspaceId, right.workspaceId) ||
      compareText(left.sessionId, right.sessionId)
  );
  return {
    sessions: sessions.slice(0, limit),
    truncated: sourceTruncated || sessions.length > limit,
    incompleteSources,
    timedOut
  };
}

async function mapBounded<T, R>(
  items: readonly T[],
  deadline: number,
  operation: (item: T) => Promise<R>
): Promise<{ readonly values: readonly (R | undefined)[]; readonly timedOut: boolean }> {
  const values: (R | undefined)[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(items.length, MAX_CONCURRENT_REQUESTS) },
    async () => {
      while (true) {
        const index = next++;
        if (index >= items.length || Date.now() >= deadline) return;
        try {
          values[index] = await operation(items[index]!);
        } catch {
          values[index] = undefined;
        }
      }
    }
  );

  const remaining = deadline - Date.now();
  if (remaining <= 0) return { values, timedOut: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), remaining);
  });
  try {
    const timedOut = await Promise.race([Promise.all(workers).then(() => false), timeout]);
    return { values, timedOut: timedOut || Date.now() >= deadline };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
