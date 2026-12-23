import type { SessionModelMessage as ModelMessage } from '../session/model-request.js';
import type { SessionModelRequest as ModelRequest } from '../session/model-request.js';
import { randomUUID } from 'node:crypto';
import { AgentError } from '../error.js';
import type { AgentModelConfiguration } from '../model/configuration.js';
import type { ModelEvent, ModelRetryState, ModelUsage } from '../model/contracts.js';
import { isProviderContextOverflow, recoverModelStream } from '../model/recovery.js';
import { modelStreamEventObservedAt } from '../model/sse.js';
import { THOUGHT_TOOL_NAME } from './context/thought-contract.js';
import type {
  ClientToolCall,
  ExecutedToolCall,
  StreamingToolRound
} from './tool-round-contract.js';
import type { AuthoritativeModelUsage } from './context/usage.js';
import type { ExecutionMode } from './contracts.js';
import { publicHostedToolEvents, publicModelUsage } from './event-projection.js';
import type { EventPayload } from './events.js';
import { PlanOutputPrefix, splitPlanOutput } from './plan-output.js';
import { ModelGenerationTiming } from './model-generation-timing.js';

export interface PreparedExecutionRound<TScope = unknown> {
  readonly request: ModelRequest;
  readonly toolScope: TScope;
}

/** Internal execution-local ports. No Session/Agent object, OS handles or terminal publisher. */
export interface ExecutionLoopInput<TScope = unknown> {
  readonly permissionStop?: () =>
    import('../tools/permission-contract.js').PermissionStop | undefined;
  readonly mode: ExecutionMode;
  readonly sourceType: 'user' | 'subagent';
  readonly signal: AbortSignal;
  readonly model: Pick<AgentModelConfiguration, 'id' | 'name'>;
  readonly messages: ModelMessage[];
  readonly toolImages: { readonly mimeType: string; readonly data: Buffer }[];
  readonly publish: (event: EventPayload, completedMessage?: ModelMessage) => Promise<void>;
  readonly appendContext: (message: ModelMessage, projected?: ModelMessage) => Promise<void>;
  readonly prepareRound: () => Promise<PreparedExecutionRound<TScope>>;
  readonly runTools: (
    calls: readonly ClientToolCall[],
    scope: TScope
  ) => Promise<ExecutedToolCall[]>;
  readonly openToolRound?: (scope: TScope) => StreamingToolRound;
  readonly startModel: (request: ModelRequest) => AsyncIterable<ModelEvent>;
  readonly recoverySignal: () => AbortSignal;
  readonly compactContext: () => Promise<boolean>;
  readonly compactionFallback?: (() => boolean) | undefined;
  readonly observeUsage: (
    usage: Omit<AuthoritativeModelUsage, 'historyMessages'> | undefined
  ) => void;
  readonly observeContextTokens: (tokens: number) => void;
  readonly afterModel?: (
    runningTools: boolean,
    closedPrefixLength: number,
    acceptedRequest?: ModelRequest,
    outputsOnly?: boolean
  ) => Promise<void>;
  readonly closeRollout?: () => Promise<void>;
  readonly checkpoint: (
    usage: ModelUsage | undefined,
    thoughtCallIds: readonly string[]
  ) => Promise<void>;
  readonly mailbox: {
    hasPending(): boolean;
    append(): Promise<boolean>;
    close(): void;
  };
}

/** Own the single model/tool loop; the SDK owns its handle, terminal events and cleanup. */
export class ExecutionLoop<TScope = unknown> {
  #finalAnswer = '';
  private readonly planOutputPrefixes = new Map<string, PlanOutputPrefix>();
  get finalAnswer(): string {
    return this.#finalAnswer;
  }
  private set finalAnswer(value: string) {
    this.#finalAnswer = value;
  }
  constructor(private readonly input: ExecutionLoopInput<TScope>) {}

  async run(): Promise<{ finalAnswer: string; usage?: ModelUsage }> {
    let drain: (() => Promise<void>) | undefined;
    try {
      return await this.runRounds((next) => {
        drain = next;
      });
    } catch (error) {
      // Preserve the original failure even if the writer is no longer usable.
      await drain?.().catch(() => undefined);
      throw error;
    }
  }

  private async runRounds(setDrain: (drain?: () => Promise<void>) => void) {
    const input = this.input;
    const { mode, messages } = input;
    let outputsOnly = false;
    let recoveringFromContextOverflow = false;
    // One identity per logical model step, shared by the adapter and SDK watchdog.
    let modelRetryState: ModelRetryState = { attempts: 0 };
    let retryTpsStartedAt: number | undefined;
    // Provider text IDs can be local to one response. Keep the first ID intact,
    // but never let a later block or round overwrite a published message in this execution.
    const publishedTextIds = new Set<string>();
    const claimTextId = (id: string) => {
      const itemId = publishedTextIds.has(id) ? randomUUID() : id;
      publishedTextIds.add(itemId);
      return itemId;
    };
    while (true) {
      let stop: string | undefined;
      let sawTool = false;
      let latestUsage: ModelUsage | undefined;
      let roundServerUsage: Omit<AuthoritativeModelUsage, 'historyMessages'> | undefined;
      const pendingTools: ClientToolCall[] = [];
      let incompleteToolCall = false;
      let discardedToolResults: Promise<ExecutedToolCall[]> | undefined;
      const round = await input.prepareRound();
      // Use the effective catalog, not mutable model settings or the first observed tool call.
      const previewPolicy =
        round.request.allowTools !== false &&
        round.request.tools.some((tool) => tool.name === 'run_code')
          ? { activityMode: true as const }
          : {};
      const streaming = mode === 'run' ? input.openToolRound?.(round.toolScope) : undefined;
      const callIds = streaming ? new Set<string>() : undefined;
      const recordedCalls = new Set<ClientToolCall>();
      const recordedResults = new Set<ClientToolCall>();
      const reasoningScope = randomUUID();
      const publishedReasoning = new Set<string>();
      const activeMessages = new Map<string, string>();
      const leadingMessageWhitespace = new Map<string, string>();
      let sawModelSemanticEvent = false;
      let recordedModelOutput = false;
      let firstModelResponseAt: number | undefined;
      let generation = new ModelGenerationTiming();
      let requestCompletedAt: number | undefined;
      let requestOutputTokens: number | undefined;
      const roundMessageCount = messages.length;
      const emitLatency = async () => {
        if (mode === 'compact' || firstModelResponseAt === undefined) return;
        await input.publish({
          type: 'model.performance',
          latencyMs: Math.max(0, Math.round(firstModelResponseAt - requestStartedAt))
        });
      };
      const emitFinalPerformance = async (completedAt: number) => {
        if (mode === 'compact') return;
        const requestDurationMs = completedAt - tpsStartedAt;
        const outputTokens = requestOutputTokens;
        if (
          outputTokens === undefined ||
          !Number.isFinite(requestDurationMs) ||
          requestDurationMs <= 0
        )
          return;
        generation.finish(completedAt);
        const outputDurationMs = Math.round(generation.durationMs ?? 0);
        // Final output tokens can include reasoning that the provider did not stream.
        const rateDurationMs = Math.max(requestDurationMs, 1_000);
        await input.publish({
          type: 'model.performance',
          ...(firstModelResponseAt === undefined
            ? {}
            : { latencyMs: Math.max(0, Math.round(firstModelResponseAt - requestStartedAt)) }),
          outputTokens,
          ...(outputDurationMs === 0 ? {} : { outputDurationMs }),
          tokensPerSecond: Number(((outputTokens * 1_000) / rateDurationMs).toFixed(2))
        });
      };
      const persistToolCalls = async (calls: readonly ClientToolCall[]) => {
        for (const call of calls) {
          if (recordedCalls.has(call)) continue;
          const message: ModelMessage = {
            role: 'tool_call',
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
            ...(call.inputMode ? { inputMode: call.inputMode } : {}),
            content: ''
          };
          await input.appendContext(message);
          messages.push(message);
          recordedCalls.add(call);
        }
      };
      const persistToolResults = async (results: readonly ExecutedToolCall[]) => {
        const byCall = new Map(results.map((result) => [result.call, result]));
        // A committed streaming batch can be interrupted before every entry starts.
        // Close its journal slots in model order without publishing synthetic tool events.
        for (const call of streaming ? recordedCalls : byCall.keys()) {
          if (recordedResults.has(call)) continue;
          const result = byCall.get(call) ?? missingToolResult(call);
          await this.persistToolResult(result);
          recordedResults.add(call);
        }
      };
      const stopTools =
        streaming === undefined
          ? undefined
          : async (cancelInFlight?: boolean) => {
              const results = await streaming.stop(cancelInFlight);
              await persistToolCalls(results.map(({ call }) => call));
              await persistToolResults(results);
            };
      setDrain(stopTools);
      const requestStartedAt = performance.now();
      const tpsStartedAt = retryTpsStartedAt ?? requestStartedAt;
      retryTpsStartedAt = undefined;
      try {
        for await (const event of input.startModel({
          ...round.request,
          ...(outputsOnly && { outputsOnly: true }),
          retryState: modelRetryState
        })) {
          if (event.type === 'output.reset') {
            if (streaming && pendingTools.length)
              throw new AgentError(
                'MAR_AGENT_MODEL_PROTOCOL_ERROR',
                'Model reset after emitting a complete tool call.'
              );
            generation = new ModelGenerationTiming();
            requestCompletedAt = undefined;
            requestOutputTokens = undefined;
            continue;
          }
          const observedAt = Math.max(
            requestStartedAt,
            modelStreamEventObservedAt(event) ?? performance.now()
          );
          if (event.type === 'output.started') {
            generation.start(observedAt);
            continue;
          }
          if (event.type === 'output.completed') {
            generation.finish(observedAt);
            continue;
          }
          if (event.type === 'output.paused') {
            generation.pause(observedAt);
            continue;
          }
          const modelResponseAt =
            mode !== 'compact' && isModelResponseEvent(event) ? observedAt : undefined;
          const isFirstModelResponse =
            modelResponseAt !== undefined && firstModelResponseAt === undefined;
          if (modelResponseAt !== undefined) {
            if (event.type !== 'output.delta') sawModelSemanticEvent = true;
            firstModelResponseAt ??= modelResponseAt;
            if (
              event.type === 'output.delta' ||
              (event.type === 'text.delta' && event.delta.length > 0)
            ) {
              generation.start(modelResponseAt);
            }
          }
          if (event.type === 'response.item') {
            // Compaction keeps only its successful checkpoint, never intermediate native output.
            if (mode === 'compact') continue;
            const message: ModelMessage = {
              role: 'provider',
              content: '',
              provider: event.provider,
              providerModelId: input.model.id,
              ...(event.contextKind === undefined ? {} : { contextKind: event.contextKind }),
              item: event.item
            };
            messages.push(message);
            await input.appendContext(message);
            recordedModelOutput = true;
          } else if (event.type === 'text.delta') {
            let delta = event.delta;
            if (mode === 'plan' && input.sourceType !== 'subagent') {
              let prefix = this.planOutputPrefixes.get(event.itemId);
              if (!prefix) {
                prefix = new PlanOutputPrefix();
                this.planOutputPrefixes.set(event.itemId, prefix);
              }
              delta = prefix.push(delta);
            }
            if (mode !== 'compact' && delta) {
              let itemId = activeMessages.get(event.itemId);
              if (itemId === undefined) {
                delta = (leadingMessageWhitespace.get(event.itemId) ?? '') + delta;
                if (!delta.trim()) {
                  leadingMessageWhitespace.set(event.itemId, delta);
                  continue;
                }
                leadingMessageWhitespace.delete(event.itemId);
                itemId = claimTextId(event.itemId);
                activeMessages.set(event.itemId, itemId);
                await input.publish({
                  type: 'message.started',
                  itemId,
                  phase: event.phase
                });
              }
              await input.publish({
                type: 'message.delta',
                itemId,
                phase: event.phase,
                delta
              });
            }
          } else if (event.type === 'text.completed') {
            leadingMessageWhitespace.delete(event.itemId);
            const phase = event.phase ?? 'final_answer';
            if (phase === 'final_answer') this.finalAnswer = event.text;
            this.planOutputPrefixes.delete(event.itemId);
            const message: ModelMessage = {
              role: 'assistant',
              content: event.text,
              ...(phase === 'commentary' ? { commentary: true } : {})
            };
            messages.push(message);
            recordedModelOutput ||= event.text.trim().length > 0;
            if (mode !== 'compact') {
              const messageId = activeMessages.get(event.itemId) ?? claimTextId(event.itemId);
              activeMessages.delete(event.itemId);
              if (mode === 'plan' && input.sourceType !== 'subagent') {
                const parts = splitPlanOutput(event.text);
                for (const [index, part] of parts.entries()) {
                  const itemId =
                    index === 0 ? messageId : claimTextId(`${messageId}:plan-part:${index}`);
                  // The last durable part closes the entire live assistant row.
                  const completedMessage = index === parts.length - 1 ? message : undefined;
                  if (part.kind === 'plan')
                    await input.publish(
                      { type: 'plan.completed', itemId, text: part.text },
                      completedMessage
                    );
                  else {
                    await input.publish(
                      {
                        type: 'message.completed',
                        itemId,
                        phase,
                        text: part.text,
                        modelId: input.model.id,
                        modelName: input.model.name
                      },
                      completedMessage
                    );
                  }
                }
              } else {
                await input.publish(
                  {
                    type: 'message.completed',
                    itemId: messageId,
                    phase,
                    text: event.text,
                    modelId: input.model.id,
                    modelName: input.model.name
                  },
                  message
                );
              }
            }
          } else if (event.type === 'usage') {
            // Adapters merge intermediate usage within the request before publishing final usage.
            if (event.final === false) continue;
            latestUsage = event.usage;
            if (event.final === true) generation.finish(observedAt);
            const outputTokens =
              typeof event.usage.outputTokens === 'number' &&
              Number.isSafeInteger(event.usage.outputTokens) &&
              event.usage.outputTokens >= 0
                ? event.usage.outputTokens
                : undefined;
            if (outputTokens !== undefined || event.final === true)
              requestOutputTokens = outputTokens;
            const reportedContext = event.usage.contextInputTokens ?? event.usage.inputTokens;
            if (
              reportedContext !== undefined &&
              Number.isSafeInteger(reportedContext) &&
              reportedContext >= 0
            ) {
              input.observeContextTokens(reportedContext);
              roundServerUsage = {
                contextInputTokens: reportedContext,
                outputTokens:
                  typeof event.usage.outputTokens === 'number' &&
                  Number.isSafeInteger(event.usage.outputTokens) &&
                  event.usage.outputTokens >= 0
                    ? event.usage.outputTokens
                    : undefined
              };
            }
            await input.publish({ type: 'usage.updated', ...publicModelUsage(event.usage) });
          } else if (event.type === 'reasoning.completed') {
            if (mode !== 'compact' && event.text.trim() && !publishedReasoning.has(event.itemId)) {
              await input.publish({
                type: 'reasoning.completed',
                ...previewPolicy,
                itemId: `${reasoningScope}:${event.itemId}`,
                representation: event.representation,
                text: event.text
              });
              publishedReasoning.add(event.itemId);
            }
          } else if (event.type === 'hosted_tool') {
            if (mode !== 'compact')
              for (const toolEvent of publicHostedToolEvents(event)) await input.publish(toolEvent);
          } else if (event.type === 'citation') {
            if (mode !== 'compact')
              await input.publish({
                type: 'citation.added',
                id: event.citation.id,
                url: event.citation.url,
                ...(event.citation.title ? { title: event.citation.title } : {})
              });
          } else if (event.type === 'client_tool.call') {
            if (mode === 'compact')
              throw new AgentError(
                'MAR_AGENT_MODEL_PROTOCOL_ERROR',
                'Compaction returned a tool call while tools were disabled.'
              );
            sawTool = true;
            if (callIds?.has(event.callId)) continue;
            callIds?.add(event.callId);
            pendingTools.push(event);
            streaming?.enqueue(event);
          } else if (event.type === 'completed') {
            stop = event.reason;
            requestCompletedAt = observedAt;
            // An adapter can still await cleanup after yielding its terminal event.
            if (stop === 'cancelled') discardedToolResults = streaming?.stop();
            else if (
              stop === 'max_output' &&
              pendingTools.some((call) => call.argumentError !== undefined)
            )
              discardedToolResults = streaming?.stop(false);
          }
          if (isFirstModelResponse) await emitLatency();
        }
        incompleteToolCall = pendingTools.some((call) => call.argumentError !== undefined);
        if (stop === 'max_output' && incompleteToolCall) pendingTools.length = 0;
        if (
          mode !== 'compact' &&
          stop !== 'cancelled' &&
          !input.signal.aborted &&
          requestCompletedAt !== undefined
        )
          await emitFinalPerformance(requestCompletedAt);
        if (!streaming) await persistToolCalls(pendingTools);
      } catch (error) {
        this.planOutputPrefixes.clear();
        // Never replace an interrupted output submission with a replay or compaction.
        if (outputsOnly) throw error;
        const mixedBatch = pendingTools.some((call) => call.argumentError !== undefined);
        // A queued exec must not become an admitted side effect while model recovery is backing off.
        const discardedOnDisconnect = mixedBatch ? streaming?.stop(false) : undefined;
        if (await recoverModelStream(error, modelRetryState, input.recoverySignal())) {
          this.finalAnswer = '';
          if (mode === 'compact') messages.splice(roundMessageCount);
          if (mixedBatch) {
            await discardedOnDisconnect;
            // The outer failure drain preserves any already admitted results without replaying.
            if (streaming?.hasAdmitted()) throw error;
            pendingTools.splice(0, pendingTools.length);
          } else if (!streaming && pendingTools.length > 0) await persistToolCalls(pendingTools);
          if (pendingTools.length === 0) {
            await stopTools?.();
            const reason = error instanceof AgentError ? error.details?.reason : undefined;
            if (
              mode !== 'compact' &&
              (reason === 'MODEL_VISIBLE_PROGRESS_TIMEOUT' || reason === 'MODEL_TOOL_INPUT_STALL')
            ) {
              input.signal.throwIfAborted();
              // Replaying unchanged input can repeat the stall. Use a user-role cue to
              // continue from completed work, not to retry the last tool. This is SDK
              // context, not a new user turn. Persist it because dropping it on replay
              // would change the prompt-cache prefix.
              const retry: ModelMessage = {
                role: 'user',
                contextKind: 'contextual',
                content: '<mar_continue/>'
              };
              await input.appendContext(retry);
              messages.push(retry);
            }
            // Runtime recovery continues the same logical request unless it runs a tool.
            retryTpsStartedAt = tpsStartedAt;
            continue;
          }
        } else if (
          mode === 'compact' &&
          !sawModelSemanticEvent &&
          isProviderContextOverflow(error) &&
          input.compactionFallback?.()
        ) {
          modelRetryState.attempts = 0;
          this.finalAnswer = '';
          continue;
        } else if (
          mode !== 'compact' &&
          !sawModelSemanticEvent &&
          isProviderContextOverflow(error)
        ) {
          if (!recoveringFromContextOverflow && (await input.compactContext())) {
            modelRetryState.attempts = 0;
            recoveringFromContextOverflow = true;
            continue;
          }
          throw new AgentError(
            'MAR_AGENT_CONTEXT_LIMIT',
            'The model rejected the compacted context as too large.',
            { cause: error }
          );
        } else throw error;
      }
      recoveringFromContextOverflow = false;
      const outputLimitReached = mode !== 'compact' && stop === 'max_output';
      if (outputLimitReached) this.finalAnswer = '';
      if (streaming && (stop === 'cancelled' || input.signal.aborted))
        throw new AgentError('MAR_AGENT_EXECUTION_CANCELLED', 'Execution cancelled.');
      // Bind measured usage to the accepted calls before appending their results.
      if (streaming && pendingTools.length) {
        input.signal.throwIfAborted();
        await persistToolCalls(pendingTools);
      }
      input.observeUsage(roundServerUsage);
      const emptyCompletion = stop === 'completed' && !sawTool && !this.finalAnswer.trim();
      outputsOnly = pendingTools.some((call) => call.outputsOnly);
      await input.afterModel?.(
        stop !== 'cancelled' && pendingTools.length > 0,
        pendingTools.length || discardedToolResults ? roundMessageCount : messages.length,
        emptyCompletion || stop === 'cancelled' || discardedToolResults ? undefined : round.request,
        outputsOnly
      );
      const toolResults = discardedToolResults
        ? await discardedToolResults
        : streaming
          ? pendingTools.length
            ? await streaming.finish()
            : []
          : await input.runTools(pendingTools, round.toolScope);
      if (discardedToolResults) await persistToolCalls(toolResults.map(({ call }) => call));
      await persistToolResults(toolResults);
      setDrain();
      // A silent provider pause must not age the last complete working rollouts.
      if (
        stop !== 'cancelled' &&
        !input.signal.aborted &&
        !discardedToolResults &&
        !incompleteToolCall &&
        toolResults.length === pendingTools.length &&
        ((stop === 'completed' && !emptyCompletion) ||
          (stop === 'pause' && recordedModelOutput) ||
          toolResults.length > 0)
      )
        await input.closeRollout?.();
      if (sawTool && input.sourceType === 'subagent') this.finalAnswer = '';
      const thoughtCallIds: string[] = [];
      for (const result of toolResults) {
        // Completed notes survive a later failure of the parent cell.
        if (result.call.name === 'run_code' || result.call.name === 'run_code_wait') {
          for (const nested of result.calls ?? []) {
            if (nested.toolName !== THOUGHT_TOOL_NAME || nested.status !== 'completed') continue;
            const title = (nested.input as { title?: unknown } | undefined)?.title;
            if (typeof title !== 'string') continue;
            await input.publish({
              type: 'thought.recorded',
              ...previewPolicy,
              callId: nested.callId,
              title
            });
            thoughtCallIds.push(nested.callId);
          }
        }
        if (result.call.name !== THOUGHT_TOOL_NAME || result.failed) continue;
        const title = (result.call.arguments as { title?: unknown } | undefined)?.title;
        if (typeof title !== 'string') continue;
        await input.publish({
          type: 'thought.recorded',
          ...previewPolicy,
          callId: result.call.callId,
          title
        });
        thoughtCallIds.push(result.call.callId);
      }
      if (!outputsOnly) await input.checkpoint(latestUsage, thoughtCallIds);
      if (input.signal.aborted) {
        const aborted = toolResults.find(
          (result): result is Extract<ExecutedToolCall, { failed: true }> => result.failed
        )?.error;
        throw aborted ?? new AgentError('MAR_AGENT_EXECUTION_CANCELLED', 'Execution cancelled.');
      }
      if (outputLimitReached && (!sawTool || incompleteToolCall)) {
        throw new AgentError(
          'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE',
          'Model output reached its limit before completing.'
        );
      }
      if (input.permissionStop?.()) {
        input.mailbox.close();
        this.finalAnswer = '';
        return { finalAnswer: '', ...(latestUsage === undefined ? {} : { usage: latestUsage }) };
      }
      if (!outputsOnly && input.mailbox.hasPending() && (await input.mailbox.append())) {
        this.finalAnswer = '';
        modelRetryState = { attempts: 0 };
        continue;
      }
      if (stop === 'completed' && !sawTool) {
        const compactSummary = mode === 'compact' ? this.finalAnswer.trim() : '';
        if (mode === 'compact' && !compactSummary)
          throw new AgentError('MAR_AGENT_COMPACT_FAILED', 'Compaction returned an empty handoff.');
        if (mode !== 'compact' && emptyCompletion) {
          const error = new AgentError(
            input.sourceType === 'subagent'
              ? 'MAR_AGENT_SUBAGENT_FAILED'
              : 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE',
            input.sourceType === 'subagent'
              ? 'Subagent completed without a final summary.'
              : 'Model completed without an answer or tool request.',
            { retryable: input.sourceType !== 'subagent' }
          );
          this.planOutputPrefixes.clear();
          if (await recoverModelStream(error, modelRetryState, input.recoverySignal())) {
            this.finalAnswer = '';
            retryTpsStartedAt = tpsStartedAt;
            continue;
          }
          throw error;
        }
        input.mailbox.close();
        return {
          finalAnswer: this.finalAnswer,
          ...(latestUsage === undefined ? {} : { usage: latestUsage })
        };
      }
      if (!sawTool && stop !== 'pause')
        throw new AgentError(
          'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE',
          'Model did not complete or request a tool.'
        );
      if (toolResults.length) modelRetryState = { attempts: 0 };
      // Provider pauses may continue without a client tool result. Reset the
      // attempt count, not the watchdog identity for the ongoing model step.
      else modelRetryState.attempts = 0;
    }
  }

  private async persistToolResult(result: ExecutedToolCall): Promise<void> {
    const input = this.input;
    if ('sourceImages' in result && result.sourceImages?.length)
      input.toolImages.push(
        ...result.sourceImages
          .filter((image) => image.dataBase64 !== undefined)
          .map((image) => ({
            mimeType: image.mimeType,
            data: Buffer.from(image.dataBase64!, 'base64')
          }))
      );
    const toolSearchTools =
      result.call.name === 'tool_search' && !result.failed
        ? result.output.toolSearchTools
        : undefined;
    const media = result.failed ? result.media : result.output.media;
    const message: ModelMessage = {
      role: 'tool',
      callId: result.call.callId,
      name: result.call.name,
      isError: result.failed,
      content: result.content,
      ...(media ? { media } : {}),
      ...(result.calls ? { calls: result.calls } : {}),
      ...(result.observations ? { observations: result.observations } : {}),
      ...(toolSearchTools === undefined ? {} : { toolSearchTools }),
      ...('images' in result && result.images?.length ? { images: result.images } : {})
    };
    await input.appendContext(
      {
        role: message.role,
        callId: result.call.callId,
        name: result.call.name,
        isError: result.failed,
        content: message.content,
        ...(message.media ? { media: message.media } : {}),
        ...(message.calls ? { calls: message.calls } : {}),
        ...(message.observations ? { observations: message.observations } : {}),
        ...(message.images?.length
          ? { images: message.images.map(({ dataBase64: _bytes, ...image }) => image) }
          : {}),
        ...(message.toolSearchTools === undefined
          ? {}
          : { toolSearchTools: message.toolSearchTools })
      },
      message
    );
    input.messages.push(message);
  }
}

function missingToolResult(call: ClientToolCall): ExecutedToolCall {
  const error = new AgentError(
    'MAR_AGENT_TOOL_RESULT_UNAVAILABLE',
    'The tool round ended without a recorded result for this call.'
  );
  return {
    call,
    failed: true,
    error,
    content: JSON.stringify({ error: error.code, message: error.message })
  };
}

function isModelResponseEvent(event: ModelEvent): boolean {
  if (event.type === 'text.delta') return event.delta.length > 0;
  if (event.type === 'text.completed' || event.type === 'reasoning.completed')
    return event.text.length > 0;
  return (
    event.type === 'response.item' ||
    event.type === 'output.delta' ||
    event.type === 'client_tool.call' ||
    event.type === 'hosted_tool' ||
    event.type === 'citation'
  );
}
