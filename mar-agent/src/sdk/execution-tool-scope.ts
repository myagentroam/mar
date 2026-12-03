import { createExecutionCodeModeContext } from './execution-code-mode.js';
import {
  currentExecutionImages,
  publicExtensionToolEventData
} from '../tools/output-projection.js';
import { requestSmartCompaction, type SmartCompactionInput } from '../runtime/compaction/smart.js';
import { withToolPermissions } from '../tools/permissions.js';
import type { SessionStore } from '../session/store/contracts.js';
import type { ClientToolDefinition } from '../tools/contracts.js';
import type { ModelImage } from '../model/image.js';
import type { ToolRuntimeContext } from '../tools/runtime-context.js';
import type { RoundToolScope } from '../tools/execution.js';
import { parseExecInput } from '../tools/local/exec.js';
import type { SessionRuntime } from './session-runtime.js';
import type { ExecutionToolSources } from './extension-tools.js';
import type { ExtensionSession } from '../extensions/session.js';
import { SESSION_CONTEXT_PROVIDER } from '../extensions/session-context.js';
import type { ExtensionOperations, ExtensionOperationContext } from '../extensions/operation.js';
import type { ExtensionPromptComposition } from '../extensions/prompt-composition.js';
import type { DeferredMcpRegistry } from '../tools/mcp/tool-search.js';
import type { ResolvedModelConfiguration } from './model-runtime.js';
import type { ExecutionMode } from './types.js';
import type { CompactFlight } from '../runtime/compaction/coordinator.js';
import type { ExecutionEventPayload } from './session-execution.js';

/** Capture immutable round tool identities, parent scope and resource capabilities. */
export function createExecutionToolScope(input: {
  readonly store: Pick<
    SessionStore,
    | 'readResource'
    | 'writeToolResultResource'
    | 'readCodeModeStateSnapshot'
    | 'retainSessionLease'
    | 'append'
    | 'commitCodeModeState'
    | 'persistResource'
    | 'setResourceUrl'
  >;
  readonly host: ToolRuntimeContext['host'];
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly mode: ExecutionMode;
  readonly controller: AbortController;
  readonly sessionWriterOwner: object;
  readonly selectedModel: ResolvedModelConfiguration;
  readonly permissionPolicy: NonNullable<ToolRuntimeContext['permissionPolicy']>;
  readonly todo: ToolRuntimeContext['todo'];
  readonly waitInterrupt: ToolRuntimeContext['waitInterrupt'];
  readonly skills: ToolRuntimeContext['skills'];
  readonly publishSkillContext: NonNullable<ToolRuntimeContext['publishSkillContext']>;
  withRecordProjection<T>(action: () => Promise<T>): Promise<T>;
  publishMcpDiscovery(names: readonly string[], signal: AbortSignal): Promise<void>;
  readonly coreExtensions: Pick<
    ExtensionSession,
    | 'epoch'
    | 'withTools'
    | 'invoke'
    | 'assertLive'
    | 'pin'
    | 'diagnose'
    | 'composeModelSystem'
    | 'services'
    | 'hooks'
  >;
  readonly operations: Pick<ExtensionOperations, 'enter'>;
  readonly scheduleTool: SessionRuntime['scheduleTool'];
  readonly sources: Pick<ExecutionToolSources, 'withFrame' | 'assertActive'>;
  readonly mcpRegistry: Pick<DeferredMcpRegistry, 'expectedTool' | 'expose'>;
  readonly autoPermissionPrompt: string;
  readonly currentExecutionToolImages: Parameters<typeof currentExecutionImages>[1];
  readonly inputImageBytes: Map<string, ModelImage>;
  snapshotTools(): readonly ClientToolDefinition[];
  captureTools(): ReturnType<ExtensionSession['capture']>;
  promptComposition(
    tools: readonly ClientToolDefinition[],
    mode: ExecutionMode
  ): ExtensionPromptComposition & { sections: ExtensionPromptComposition['sections'] };
  smartInput(): SmartCompactionInput | undefined;
  modelInputImages(): readonly ModelImage[] | undefined;
  startCompact(input: { async: true }): CompactFlight;
  preparedPrompt(): Awaited<ReturnType<ExtensionSession['composeModelSystem']>> | undefined;
  clearPreparedPrompt(): void;
  operation<T>(run: (call: ExtensionOperationContext) => T): T;
  emit(event: ExecutionEventPayload, assertLive?: () => void): Promise<void>;
}) {
  const {
    store,
    host,
    sessionId,
    executionId,
    turnId,
    mode,
    controller,
    sessionWriterOwner,
    selectedModel,
    permissionPolicy,
    todo,
    waitInterrupt,
    skills,
    coreExtensions,
    operations,
    scheduleTool,
    sources,
    mcpRegistry,
    autoPermissionPrompt,
    currentExecutionToolImages,
    inputImageBytes,
    snapshotTools,
    captureTools,
    promptComposition,
    smartInput,
    modelInputImages,
    startCompact,
    preparedPrompt,
    clearPreparedPrompt,
    operation,
    emit
  } = input;
  const captureRoundToolScope = () => {
    const roundTools = snapshotTools();
    const availableBindings = captureTools();
    const roundBindings = new Map(
      roundTools.map((tool) => [tool.name, availableBindings.get(tool.name)!])
    );
    const defaultComposition = promptComposition(roundTools, mode === 'compact' ? 'run' : mode);
    if (permissionPolicy.mode === 'auto')
      defaultComposition.sections = [
        ...defaultComposition.sections,
        { id: 'core:auto-permission', text: autoPermissionPrompt }
      ];
    const roundMcpExpectations = new Map(
      roundTools
        .filter((tool) => roundBindings.get(tool.name)?.mcp !== undefined)
        .map((tool) => [tool.name, mcpRegistry.expectedTool(tool.name)])
    );
    const roundSmartInput = smartInput();
    const modelMessages =
      mode === 'compact'
        ? undefined
        : coreExtensions.services.resolve(SESSION_CONTEXT_PROVIDER)?.wake;
    const toolContext: ToolRuntimeContext = {
      imageStore: store,
      host: host,
      requestSmartCompact: () => {
        controller.signal.throwIfAborted();
        requestSmartCompaction(
          selectedModel.smartCompactEnabled === true && roundSmartInput === smartInput()
            ? roundSmartInput
            : undefined,
          () => {
            // The Session owns this background operation, not the short-lived tool callback.
            operations.enter(
              {
                sessionId,
                sessionEpoch: coreExtensions.epoch,
                executionId,
                turnId,
                actor: 'sdk',
                entry: 'native-api',
                signal: controller.signal
              },
              () => startCompact({ async: true })
            );
          }
        );
      },
      permissionPolicy,
      writeToolResultResource: (text) => store.writeToolResultResource(sessionId, text),
      todo,
      ...(modelMessages === undefined ? {} : { contextUpdates: modelMessages }),
      mode,
      sessionId,
      executionId,
      modelId: selectedModel.id,
      signal: controller.signal,
      waitInterrupt,
      emit,
      skills: skills,
      publishSkillContext: input.publishSkillContext,
      invokeTool: async (call, context, caller) => {
        let active = true;
        const invoke = () =>
          coreExtensions.withTools(roundBindings, scheduleTool, () =>
            withToolPermissions(permissionPolicy, () =>
              operations.enter(
                {
                  sessionId,
                  sessionEpoch: coreExtensions.epoch,
                  executionId,
                  turnId,
                  actor: caller === 'programmatic' ? 'code-mode' : 'model',
                  entry: caller,
                  ...(context.parentCallId === undefined
                    ? {}
                    : { parentToolCallId: context.parentCallId }),
                  ...(context.waitInterrupt === undefined
                    ? {}
                    : { waitInterrupt: context.waitInterrupt }),
                  ...(call.callId === undefined
                    ? {}
                    : {
                        publishEventData: async (value: Readonly<Record<string, unknown>>) => {
                          if (!active) return;
                          context.signal.throwIfAborted();
                          const data = publicExtensionToolEventData(value);
                          if (data === undefined) return;
                          await context.emit({
                            type: 'tool.updated',
                            toolName: call.name,
                            callId: call.callId!,
                            ...(context.parentCallId === undefined
                              ? {}
                              : { parentCallId: context.parentCallId }),
                            data
                          });
                        }
                      }),
                  signal: context.signal
                },
                (operation) =>
                  coreExtensions.invoke(
                    call,
                    operation,
                    roundBindings,
                    caller === 'direct' && context.parentCallId === undefined
                      ? context.admitEarlyHandler
                      : undefined
                  )
              )
            )
          );
        try {
          return await sources.withFrame(context, invoke);
        } finally {
          active = false;
        }
      }
    };
    const recentImages = async () => {
      const inputImages = await Promise.all(
        (modelInputImages() ?? []).map(async (image) => {
          if (image.dataBase64 !== undefined || image.resourceId === undefined) return image;
          const cached = inputImageBytes.get(image.resourceId);
          if (cached !== undefined) return cached;
          const source = await store.readResource(sessionId, image.resourceId);
          const restored = { ...image, ...source };
          inputImageBytes.set(image.resourceId, restored);
          return restored;
        })
      );
      return currentExecutionImages(inputImages, currentExecutionToolImages);
    };
    const toolScope: RoundToolScope = {
      context: toolContext,
      tools: roundTools,
      canDispatchEarly: (call) => {
        if (
          call.name !== 'exec' ||
          call.argumentError !== undefined ||
          !call.callId ||
          call.callId === 'unknown' ||
          roundBindings.get('exec')?.source.kind !== 'builtin' ||
          coreExtensions.hooks.hasInterceptors('tool.invoke', call) ||
          !call.arguments ||
          typeof call.arguments !== 'object' ||
          Array.isArray(call.arguments)
        )
          return false;
        if (!permissionPolicy.canDispatchWhileStreaming(call.arguments as Record<string, unknown>))
          return false;
        try {
          return 'command' in parseExecInput(call.arguments);
        } catch {
          return false;
        }
      },
      expectations: roundMcpExpectations,
      extensionToolNames: new Set(
        [...roundBindings.values()]
          .filter(
            (binding) => binding.source.kind === 'host' || binding.source.kind === 'extension'
          )
          .map((binding) => binding.definition.name)
      ),
      schedule: scheduleTool,
      assertLive: () => coreExtensions.assertLive(),
      assertExecutionLive: () => sources.assertActive(),
      emit: (event, assertLive) =>
        emit(event, () => {
          coreExtensions.assertLive();
          assertLive?.();
        }),
      searchMcpTools: (arguments_, searchSignal, caller) =>
        input.withRecordProjection(() =>
          mcpRegistry.expose(arguments_, {
            signal: searchSignal,
            ...(caller === 'programmatic'
              ? { publish: (names) => input.publishMcpDiscovery(names, searchSignal) }
              : {})
          })
        ),
      recentImages,
      captureCodeContext: () => ({
        ...toolContext,
        waitInterrupt: undefined
      }),
      codeModeContext: createExecutionCodeModeContext({
        store,
        sessionId,
        executionId,
        turnId,
        writerOwner: sessionWriterOwner,
        supportsImages: selectedModel.inputCapabilities.includes('IMAGE'),
        tools: roundTools,
        permissionStop: (callId) =>
          permissionPolicy.stop?.source.parentCallId === callId ? permissionPolicy.stop : undefined,
        assertLive: () => coreExtensions.assertLive(),
        pin: () => coreExtensions.pin(),
        cleanupFailed: () =>
          coreExtensions.diagnose({ code: 'MAR_AGENT_EXTENSION_CLEANUP_FAILED', sessionId })
      })
    };
    return {
      roundTools,
      roundBindings,
      toolScope,
      async composeSystemPrompt() {
        const composed =
          preparedPrompt() ??
          (await operation((call) => coreExtensions.composeModelSystem(defaultComposition, call)));
        clearPreparedPrompt();
        return composed;
      }
    };
  };
  return captureRoundToolScope;
}
