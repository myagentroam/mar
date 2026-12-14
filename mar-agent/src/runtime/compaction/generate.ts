import type { ClientToolDefinition } from '../../tools/contracts.js';
import type { SessionModelMessage as ModelMessage } from '../../session/model-request.js';
import type { SessionModelRequest as ModelRequest } from '../../session/model-request.js';
import { AgentError } from '../../error.js';
import type { ExtensionCompactResult } from './contracts.js';
import type {
  ModelEvent,
  ModelRetryState,
  ModelTurnSession,
  ModelUsage
} from '../../model/contracts.js';
import { isProviderContextOverflow, recoverModelStream } from '../../model/recovery.js';
import { estimatedRequestTokens } from '../context/request-budget.js';
import { shouldUseNativeCompaction, type AuthoritativeModelUsage } from '../context/usage.js';
import {
  buildCompactionInput,
  buildCompactionMessages,
  buildNativeCompactionMessages
} from './history.js';
import type { CompactionOperation } from './operation.js';

interface CompactionSnapshot {
  // Durable evidence excludes runtime-only context; nativeRequest is its captured model projection.
  readonly history: readonly ModelMessage[];
  readonly nativeRequest: {
    readonly messages: readonly ModelMessage[];
    readonly visibleMessages?: readonly ModelMessage[];
    // Present only when the selected model accepts historical images.
    prepare?(request: ModelRequest, signal: AbortSignal): Promise<ModelRequest>;
    assertCurrent?(): void;
  };
  readonly system: string;
  readonly systemBlocks?: ModelRequest['systemBlocks'];
  readonly tools: readonly ClientToolDefinition[];
  readonly contextWindowTokens: number;
  readonly latestUsage: AuthoritativeModelUsage | undefined;
  readonly reasoningEffort: NonNullable<ModelRequest['reasoningEffort']>;
  readonly focus?: string;
  readonly reason: 'manual' | 'automatic';
  readonly promptCacheKey: string;
}

interface CompactionGeneration {
  // Borrowed resources: the SDK owns their creation and unique finalization.
  readonly operation: CompactionOperation;
  readonly turn: ModelTurnSession;
  readonly generateExtension: (
    history: readonly ModelMessage[],
    reason: 'manual' | 'automatic',
    focus: string | undefined,
    operation: CompactionOperation
  ) => Promise<ExtensionCompactResult | undefined>;
  readonly transformRequest: (request: ModelRequest) => Promise<ModelRequest>;
  readonly stream: (
    start: (signal: AbortSignal) => AsyncIterable<ModelEvent>,
    signal: AbortSignal
  ) => AsyncIterable<ModelEvent>;
  readonly observeUsage: (usage: ModelUsage) => Promise<void>;
  readonly onAttemptDiagnostic: NonNullable<ModelRequest['onAttemptDiagnostic']>;
}

/** Generate a candidate from an isolated snapshot; never commit or adopt active context. */
export async function generateCompactionCandidate(
  snapshot: CompactionSnapshot,
  dependencies: CompactionGeneration
): Promise<ExtensionCompactResult> {
  const { operation, turn } = dependencies;
  const focus = snapshot.focus === undefined ? {} : { focus: snapshot.focus };
  const nativeMessages = buildNativeCompactionMessages(snapshot.nativeRequest.messages, focus);
  const overhead = estimatedRequestTokens(
    snapshot.system,
    buildCompactionMessages(''),
    snapshot.tools
  );
  const inputTokens = Math.max(0, snapshot.contextWindowTokens - overhead);
  let usingNativeMessages = shouldUseNativeCompaction({
    estimatedRequestTokens: estimatedRequestTokens(
      snapshot.system,
      snapshot.nativeRequest.visibleMessages
        ? buildNativeCompactionMessages(snapshot.nativeRequest.visibleMessages, focus)
        : nativeMessages,
      snapshot.tools
    ),
    contextWindowTokens: snapshot.contextWindowTokens,
    latestUsage: snapshot.latestUsage,
    historyMessages: snapshot.history,
    appendedMessages: nativeMessages.slice(-1)
  });
  const fallbackMessages = () =>
    buildCompactionMessages(
      buildCompactionInput(snapshot.history, {
        ...(snapshot.focus === undefined ? {} : { focus: snapshot.focus }),
        maxTokens: Math.max(1, inputTokens)
      })
    );
  let messages = usingNativeMessages ? nativeMessages : fallbackMessages();
  const retryState: ModelRetryState = { attempts: 0 };
  const extension = await dependencies.generateExtension(
    snapshot.history,
    snapshot.reason,
    snapshot.focus,
    operation
  );
  operation.signal.throwIfAborted();
  if (extension) {
    if (extension.usage) await dependencies.observeUsage(extension.usage);
    return extension;
  }
  while (true) {
    if (inputTokens === 0)
      throw new AgentError(
        'MAR_AGENT_CONTEXT_LIMIT',
        'Compaction prompt exceeds the selected model context window.'
      );
    let summary = '';
    let usage: ModelUsage | undefined;
    try {
      let request: ModelRequest = {
        ...(await dependencies.transformRequest({
          retryState,
          system: snapshot.system,
          ...(snapshot.systemBlocks === undefined ? {} : { systemBlocks: snapshot.systemBlocks }),
          messages,
          tools: snapshot.tools,
          toolChoice: 'none',
          promptCacheKey: snapshot.promptCacheKey,
          reasoningEffort: snapshot.reasoningEffort,
          onAttemptDiagnostic: dependencies.onAttemptDiagnostic
        })),
        // Middleware cannot relax Compact's tool policy.
        toolChoice: 'none',
        preserveToolChoiceForCache: usingNativeMessages
      };
      const media = usingNativeMessages ? snapshot.nativeRequest.prepare : undefined;
      if (media) {
        // The synthetic control row is not historical evidence, even after middleware rewrites it.
        request.messages = request.messages.map((message) =>
          message.contextKind === 'compact_control' ? textOnlyMessage(message) : message
        );
        request = await operation.generate((signal) => media(request, signal));
      } else request = textOnlyRequest(request);
      for await (const event of dependencies.stream(
        (signal) =>
          operation.start(
            {
              start: (request) => {
                // STARTED publication can yield to visual GC after materialization.
                if (usingNativeMessages) snapshot.nativeRequest.assertCurrent?.();
                return turn.start(request, signal);
              }
            },
            request
          ),
        operation.signal
      )) {
        if (event.type === 'text.completed' && (event.phase ?? 'final_answer') === 'final_answer')
          summary = event.text.trim();
        else if (event.type === 'usage') {
          usage = event.usage;
          await dependencies.observeUsage(event.usage);
        } else if (event.type === 'client_tool.call' || event.type === 'hosted_tool')
          throw new AgentError(
            'MAR_AGENT_MODEL_PROTOCOL_ERROR',
            'Compaction returned a tool call while tools were disabled.'
          );
      }
    } catch (error) {
      if (await recoverModelStream(error, retryState, operation.signal)) continue;
      if (
        usingNativeMessages &&
        (isProviderContextOverflow(error) ||
          (error instanceof AgentError && error.code === 'MAR_AGENT_INLINE_MEDIA_LIMIT'))
      ) {
        usingNativeMessages = false;
        messages = fallbackMessages();
        retryState.attempts = 0;
        continue;
      }
      if (isProviderContextOverflow(error))
        throw new AgentError(
          'MAR_AGENT_CONTEXT_LIMIT',
          'The compaction request exceeds the model context window.',
          { cause: error }
        );
      throw error;
    }
    if (!summary) throw new AgentError('MAR_AGENT_COMPACT_FAILED', 'Automatic compact failed.');
    // User excerpts without the actions and corrections they prompted can mislead continuation.
    return { summary, ...(usage === undefined ? {} : { usage }) };
  }
}

function textOnlyRequest(request: ModelRequest): ModelRequest {
  const { images: _images, ...text } = request;
  return {
    ...text,
    // Middleware may rewrite text, but cannot re-enable media on a text-only attempt.
    messages: text.messages.map(textOnlyMessage)
  };
}

function textOnlyMessage(message: ModelMessage): ModelMessage {
  if (
    !message.media &&
    !message.images &&
    !message.contentParts?.some((part) => part.type === 'image')
  )
    return message;
  const { media: _media, images: _images, contentParts, ...row } = message;
  return {
    ...row,
    ...(contentParts === undefined
      ? {}
      : { contentParts: contentParts.filter((part) => part.type === 'text') })
  };
}
