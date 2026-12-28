import { spawnSync } from 'node:child_process';
import {
  forkSession,
  getSessionInfo,
  getSessionMessages,
  listSessions,
  query,
  type CanUseTool,
  type Options,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKSessionInfo,
  type SDKUserMessage,
  type SessionMessage
} from '@anthropic-ai/claude-agent-sdk';
import {
  minimalRunnerEnvironment,
  platformCliInvocation,
  runRunnerProbe
} from '../../operational.js';
import { withIntelligentUi } from '../intelligent-ui.js';

export interface ClaudeCodeProbe {
  readonly available: boolean;
  readonly compatible: boolean;
  readonly version?: string;
  readonly authenticated: boolean;
}

export interface ClaudeQueryInput {
  readonly prompt: string;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly access?: string | null;
  readonly attachments?: readonly ClaudeImageAttachment[];
  readonly onPermission: CanUseTool;
  readonly onMessage: (message: SDKMessage) => void;
  readonly environment?: Readonly<Record<string, string>>;
  readonly mcpServers?: NonNullable<Options['mcpServers']>;
  readonly personalInstructions?: string;
  readonly intelligentUi?: boolean;
}

function claudePromptOptions({
  personalInstructions,
  intelligentUi
}: Pick<ClaudeQueryInput, 'personalInstructions' | 'intelligentUi'>): Pick<
  Options,
  'systemPrompt' | 'extraArgs'
> {
  // Keep the existing preset selection. Intelligent UI alone appends to the SDK's minimal base.
  if (personalInstructions !== undefined) {
    return {
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: withIntelligentUi(personalInstructions, intelligentUi)
      }
    };
  }
  const guidance = withIntelligentUi(undefined, intelligentUi);
  return guidance === undefined ? {} : { extraArgs: { 'append-system-prompt': guidance } };
}

/** Image blocks accepted by the Claude Agent SDK message input. */
export interface ClaudeImageAttachment {
  readonly mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly dataBase64: string;
}

export interface ClaudeRunHandle {
  readonly completed: Promise<void>;
  interrupt(): Promise<void>;
  cancel(): void;
}

/** The small injectable surface prevents tests from depending on authentication. */
export interface ClaudeSdkBindings {
  readonly query: (input: {
    readonly prompt: string | AsyncIterable<SDKUserMessage>;
    readonly options: Options;
  }) => Query;
  readonly listSessions: (options: {
    readonly dir?: string;
    readonly includeWorktrees?: boolean;
  }) => Promise<SDKSessionInfo[]>;
  readonly getSessionInfo: (
    sessionId: string,
    options: { readonly dir?: string }
  ) => Promise<SDKSessionInfo | undefined>;
  readonly getSessionMessages: (
    sessionId: string,
    options: { readonly dir?: string }
  ) => Promise<SessionMessage[]>;
  readonly forkSession?: typeof forkSession;
}

const nativeBindings: ClaudeSdkBindings = {
  query,
  listSessions,
  getSessionInfo,
  getSessionMessages
};

/**
 * Adapter for the supported Agent SDK APIs only. It neither parses nor writes
 * Claude JSONL transcripts. A caller must serialize resume operations itself.
 */
export class ClaudeAgentSdkAdapter {
  constructor(private readonly sdk: ClaudeSdkBindings = nativeBindings) {}

  start(input: ClaudeQueryInput): ClaudeRunHandle {
    const abortController = new AbortController();
    const stream = this.sdk.query({
      prompt: streamUserMessage(
        toUserMessage(input.prompt, input.attachments),
        abortController.signal
      ),
      options: {
        cwd: input.cwd,
        includePartialMessages: true,
        // Claude SDK defaults CLAUDE_CODE_ENTRYPOINT to sdk-ts. Keep the
        // transcript discoverable by the same VS Code session filters used by
        // the external Claude Code extension.
        env: {
          ...minimalRunnerEnvironment(),
          ...input.environment,
          CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
          // Idle confirms background work has drained even without another parent result.
          CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1'
        },
        ...(input.resumeSessionId === undefined ? {} : { resume: input.resumeSessionId }),
        ...(input.model === undefined || input.model === null ? {} : { model: input.model }),
        ...(isClaudeEffort(input.effort) ? { effort: input.effort } : {}),
        permissionMode: claudePermissionMode(input.access),
        // This is the SDK's documented API-side public summary mode. We never
        // enable or forward raw thinking deltas to the Workbench.
        settings: { showThinkingSummaries: true },
        ...claudePromptOptions(input),
        abortController,
        canUseTool: input.onPermission,
        ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers })
      }
    });
    const completed = consume(stream, input.onMessage);
    return {
      completed,
      async interrupt() {
        await stream.interrupt();
      },
      cancel() {
        abortController.abort();
        stream.close();
      }
    };
  }

  listSessions(cwd: string): Promise<SDKSessionInfo[]> {
    // The SDK otherwise includes all sibling git worktrees by default.  A
    // MAR Workspace must only project sessions whose native cwd belongs to
    // that registered Workspace.
    return this.sdk.listSessions({ dir: cwd, includeWorktrees: false });
  }

  readSession(sessionId: string, cwd: string): Promise<SessionMessage[]> {
    return this.sdk.getSessionMessages(sessionId, { dir: cwd });
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    upToMessageId: string,
    title: string
  ): Promise<string> {
    const result = await (this.sdk.forkSession ?? forkSession)(sessionId, {
      dir: cwd,
      upToMessageId,
      title
    });
    return result.sessionId;
  }

  sessionInfo(sessionId: string, cwd: string): Promise<SDKSessionInfo | undefined> {
    return this.sdk.getSessionInfo(sessionId, { dir: cwd });
  }

  /**
   * The SDK publishes the authoritative, session-specific command list in its
   * first system/init record.  Keep the input stream empty and stop as soon as
   * that record arrives so discovery never submits a user prompt.
   */
  async discoverSlashCommands(cwd: string): Promise<readonly string[]> {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 3_000);
    const emptyInput: AsyncIterable<SDKUserMessage> = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(() => undefined);
        yield* [];
      }
    };
    const stream = this.sdk.query({
      prompt: emptyInput,
      options: { cwd, env: minimalRunnerEnvironment(), abortController }
    });
    try {
      for await (const message of stream) {
        const candidate = message as SDKMessage & { slash_commands?: unknown };
        if (
          candidate.type === 'system' &&
          (candidate as { subtype?: unknown }).subtype === 'init' &&
          Array.isArray(candidate.slash_commands)
        ) {
          return candidate.slash_commands.filter(
            (value): value is string =>
              typeof value === 'string' && /^[A-Za-z0-9_./-]{1,128}$/.test(value)
          );
        }
      }
      return [];
    } finally {
      clearTimeout(timeout);
      abortController.abort();
      stream.close();
    }
  }
}

function isClaudeEffort(
  value: string | null | undefined
): value is 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  return (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  );
}

function claudePermissionMode(
  access: string | null | undefined
): 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' {
  if (access === 'accept-edits') return 'acceptEdits';
  if (access === 'bypass') return 'bypassPermissions';
  if (access === 'plan') return 'plan';
  return 'default';
}

/** Keeps the SDK control stream open for approvals and interruption until the Run ends. */
async function* streamUserMessage(message: SDKUserMessage, signal: AbortSignal) {
  if (signal.aborted) return;
  yield message;
  if (!signal.aborted) {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true })
    );
  }
}

function toUserMessage(
  content: string,
  attachments: readonly ClaudeImageAttachment[] = []
): SDKUserMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content:
        attachments.length === 0
          ? content
          : [
              { type: 'text', text: content },
              ...attachments.map((attachment) => ({
                type: 'image' as const,
                source: {
                  type: 'base64' as const,
                  media_type: attachment.mime,
                  data: attachment.dataBase64
                }
              }))
            ]
    },
    parent_tool_use_id: null,
    shouldQuery: true
  };
}

async function consume(
  stream: AsyncIterable<SDKMessage>,
  onMessage: (message: SDKMessage) => void
) {
  for await (const message of stream) onMessage(message);
}

export function probeClaudeCode(command = 'claude'): ClaudeCodeProbe {
  const versionInvocation = platformCliInvocation(command, ['--version']);
  const versionResult = spawnSync(versionInvocation.command, versionInvocation.args, {
    encoding: 'utf8',
    timeout: 3_000
  });
  const version = versionResult.status === 0 ? versionResult.stdout.trim() : undefined;
  const authInvocation = platformCliInvocation(command, ['auth', 'status', '--json']);
  const authResult = spawnSync(authInvocation.command, authInvocation.args, {
    encoding: 'utf8',
    timeout: 3_000
  });
  let authenticated = false;
  if (authResult.status === 0) {
    try {
      const parsed = JSON.parse(authResult.stdout) as { loggedIn?: unknown };
      authenticated = parsed.loggedIn === true;
    } catch {
      authenticated = false;
    }
  }
  return {
    available: version !== undefined,
    compatible: version !== undefined && /^2\.1\./.test(version),
    ...(version === undefined ? {} : { version }),
    authenticated
  };
}

export async function probeClaudeCodeAsync(command = 'claude'): Promise<ClaudeCodeProbe> {
  const versionInvocation = platformCliInvocation(command, ['--version']);
  const versionResult = await runRunnerProbe(versionInvocation.command, versionInvocation.args, {
    env: minimalRunnerEnvironment(),
    timeoutMs: 3_000
  });
  const version = versionResult.status === 0 ? versionResult.stdout.trim() : undefined;
  const authInvocation = platformCliInvocation(command, ['auth', 'status', '--json']);
  const authResult = await runRunnerProbe(authInvocation.command, authInvocation.args, {
    env: minimalRunnerEnvironment(),
    timeoutMs: 3_000,
    logStderr: false
  });
  let authenticated = false;
  if (authResult.status === 0) {
    try {
      const parsed = JSON.parse(authResult.stdout) as { loggedIn?: unknown };
      authenticated = parsed.loggedIn === true;
    } catch {
      authenticated = false;
    }
  }
  return {
    available: version !== undefined,
    compatible: version !== undefined && /^2\.1\./.test(version),
    ...(version === undefined ? {} : { version }),
    authenticated
  };
}

export function denyPermission(message = 'USER_DECISION_REJECTED'): PermissionResult {
  return { behavior: 'deny', message };
}
