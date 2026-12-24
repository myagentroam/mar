export { userInputQuestions } from './conversation-user-input.js';
export { reasoningPreview } from './conversation-reasoning.js';
import {
  normalizeReasoningPreview,
  selectReasoningPreview,
  type ReasoningPreview
} from './conversation-reasoning.js';
import {
  type AgentOperationPresentation,
  fileChangeDiffSchema,
  notificationInputSchema,
  fileDeliverySchema,
  type FileDelivery,
  miniAppArtifactSchema,
  type MiniAppArtifactReference
} from '@myagentroam/protocol';
import { conversationPayload } from './conversation-history.js';
import { showsContextCompaction } from './conversation-compaction.js';
import type { Approval, ConversationItem } from '../model/workbench.js';
import { translate } from '../service/locale-preference-service.js';
import { conversationUiEnUS } from '../i18n/conversation-ui.en-US.js';
import { agentOperation, agentOperationTargets } from './agent-operation-presentation.js';
import {
  whiteboardOperation,
  whiteboardOperationTitle
} from './whiteboard-operation-presentation.js';
import { composerMessageCopyText, composerMessagePresentation } from './composer-message.js';
import {
  imageGenerationStatus,
  toolPresentation,
  toolPresentationReadPaths,
  toolPresentationReadRange,
  toolPresentationStatus,
  toolPresentationTitle,
  toolPresentationText,
  toolPresentationDetails,
  toolOutputDetail,
  readToolOutput
} from './tool-presentation.js';

export type ConversationDisplayItem =
  | {
      readonly type: 'item';
      readonly id: string;
      readonly item: ConversationItem;
      readonly files?: readonly FileDelivery[];
      readonly miniApp?: MiniAppArtifactReference;
      readonly notification?: ReturnType<typeof notificationInputSchema.parse>;
    }
  | {
      readonly type: 'image_generation';
      readonly id: string;
      readonly item: ConversationItem;
    }
  | {
      readonly type: 'reasoning_group';
      readonly id: string;
      readonly items: readonly ConversationItem[];
      readonly text: string;
      readonly preview: ReasoningPreview | undefined;
      readonly completed: boolean;
    }
  | {
      readonly type: 'skill_group';
      readonly id: string;
      readonly items: readonly ConversationItem[];
    }
  | {
      readonly type: 'read_group';
      readonly id: string;
      readonly items: readonly ConversationItem[];
    }
  | {
      readonly type: 'tool_group';
      readonly webKind?: 'WEB_SEARCH' | 'WEB_FETCH';
      readonly id: string;
      readonly items: readonly ConversationItem[];
    }
  | {
      readonly type: 'subagent_group';
      readonly id: string;
      readonly items: readonly ConversationItem[];
    }
  | {
      readonly type: 'command_group';
      readonly id: string;
      readonly items: readonly ConversationItem[];
    }
  | {
      readonly type: 'file_change_group';
      readonly id: string;
      readonly items: readonly ConversationItem[];
    };

export interface FileChangeEntry {
  readonly sourceId?: string;
  readonly changeId?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly diff?: import('@myagentroam/protocol').FileChangeDiff;
  readonly path: string;
  readonly change: string;
  readonly status: string;
}

const nodeMessageKeysByCanonicalText: Readonly<Record<string, string>> = {
  'Image generation completed': 'nodeMessages.imageGenerationCompleted',
  'Image generation failed': 'nodeMessages.imageGenerationFailed',
  '[Image content filtered]': 'nodeMessages.imageContentFiltered',
  '(Unable to display)': 'nodeMessages.unavailable',
  'Context compacted': 'nodeMessages.contextCompacted',
  '(No command provided)': 'nodeMessages.commandMissing',
  Searching: 'nodeMessages.searching',
  'Generating image': 'nodeMessages.generatingImage',
  'Image generated': 'nodeMessages.imageGenerated',
  '[Image content extracted]': 'nodeMessages.imageContentExtracted',
  'OpenCode applied the patch': 'nodeMessages.patchApplied'
};

const nodeMessageKeysByCode: Readonly<Record<string, string>> = {
  TOOL_RUNNING_WITH_DURATION: 'nodeMessages.toolRunning',
  TOOL_RUNNING: 'nodeMessages.toolRunningNoDuration',
  CONTEXT_COMPACTED: 'nodeMessages.contextCompacted',
  SEARCHING: 'nodeMessages.searching',
  GENERATING_IMAGE: 'nodeMessages.generatingImage',
  IMAGE_GENERATION_COMPLETED: 'nodeMessages.imageGenerationCompleted',
  OPENCODE_PATCH_APPLIED: 'nodeMessages.patchApplied'
};

export function stringField(value: Record<string, unknown>, key: string): string {
  const messageCode = value[`${key}Code`];
  const codeKey = typeof messageCode === 'string' ? nodeMessageKeysByCode[messageCode] : undefined;
  if (codeKey !== undefined) {
    const rawParameters = value[`${key}Parameters`];
    const parameters =
      typeof rawParameters === 'object' && rawParameters !== null && !Array.isArray(rawParameters)
        ? Object.fromEntries(
            Object.entries(rawParameters).filter(
              (entry): entry is [string, string | number] =>
                typeof entry[1] === 'string' || typeof entry[1] === 'number'
            )
          )
        : undefined;
    return translate(codeKey, parameters);
  }
  const messageKey = value[`${key}Key`];
  if (typeof messageKey === 'string' && messageKey.startsWith('nodeMessages.')) {
    const rawParameters = value[`${key}Parameters`];
    const parameters =
      typeof rawParameters === 'object' && rawParameters !== null && !Array.isArray(rawParameters)
        ? Object.fromEntries(
            Object.entries(rawParameters).filter(
              (entry): entry is [string, string | number] =>
                typeof entry[1] === 'string' || typeof entry[1] === 'number'
            )
          )
        : undefined;
    return translate(messageKey, parameters);
  }
  const text = typeof value[key] === 'string' ? (value[key] as string).trim() : '';
  const canonicalKey = nodeMessageKeysByCanonicalText[text];
  return canonicalKey === undefined ? text : translate(canonicalKey);
}

function rawTextField(value: Record<string, unknown>, key: string): string {
  return typeof value[key] === 'string' ? value[key] : '';
}

function reasoningSections(value: Record<string, unknown>): string[] {
  return (Array.isArray(value.sections) ? value.sections : [])
    .map((section) =>
      typeof section === 'object' && section !== null
        ? stringField(section as Record<string, unknown>, 'text')
        : ''
    )
    .filter(Boolean);
}

function groupType(
  item: ConversationItem | undefined
):
  | 'reasoning_group'
  | 'tool_group'
  | 'WEB_SEARCH'
  | 'WEB_FETCH'
  | 'read_group'
  | 'skill_group'
  | 'subagent_group'
  | 'command_group'
  | 'file_change_group'
  | undefined {
  if (item === undefined) return undefined;
  if (item.permissionStop !== undefined) return undefined;
  if (item.kind === 'user_message' && item.processGroup !== undefined) return 'subagent_group';
  if (item.kind === 'reasoning') return 'reasoning_group';
  if (item.kind === 'command_execution') return 'command_group';
  if (item.kind === 'file_change') return 'file_change_group';
  if (item.kind === 'tool_call') {
    const payload = conversationPayload(item.payload);
    if (isSubagentToolCall(payload) || whiteboardOperation(payload)) return 'subagent_group';
    const presentation = toolPresentation(item.payload);
    if (presentation?.kind === 'READ') return 'read_group';
    // Only process members gain a grouped heading. Detail-only facts stay in ordinary tools.
    if (
      item.processGroup?.id &&
      (presentation?.kind === 'WEB_SEARCH' || presentation?.kind === 'WEB_FETCH')
    )
      return presentation.kind;
    if (presentation?.kind === 'SKILL' && item.processGroup?.id) return 'skill_group';
    if (!presentation && !isImageGenerationItem(item)) return 'tool_group';
  }
  return undefined;
}

function isImageGenerationItem(item: ConversationItem): boolean {
  if (item.kind !== 'tool_call') return false;
  const value = conversationPayload(item.payload);
  return value !== undefined && !isSubagentToolCall(value) && isImageGenerationPayload(value);
}

function reasoningData(item: ConversationItem): {
  text: string;
  preview: ReasoningPreview | undefined;
} {
  const payload = conversationPayload(item.payload) ?? {};
  const text = reasoningSections(payload).join('\n\n');
  return { text, preview: normalizeReasoningPreview(item.id, text, payload.representation) };
}

/** Facts needed by a process even when its display entry is not mounted. */
export function conversationProcessItemFacts(
  item: ConversationItem,
  mounted: boolean
): {
  visible: boolean;
  executing: boolean;
  reasoning?: ConversationDisplayItem;
  preview?: ReasoningPreview;
} {
  if (item.kind === 'reasoning' && item.permissionStop === undefined) {
    const { text, preview } = reasoningData(item);
    if (!text.trim()) return { visible: false, executing: false };
    return {
      visible: true,
      executing: false,
      ...(preview === undefined ? {} : { preview }),
      ...(mounted
        ? {
            reasoning: {
              type: 'reasoning_group' as const,
              id: item.id,
              items: [item],
              text,
              preview,
              completed: true
            }
          }
        : {})
    };
  }
  if (
    item.kind === 'assistant_message' &&
    !stringField(conversationPayload(item.payload) ?? {}, 'text').trim()
  )
    return { visible: false, executing: false };
  const type = item.status === 'IN_PROGRESS' ? groupType(item) : undefined;
  return {
    visible: true,
    executing:
      item.status === 'IN_PROGRESS' &&
      (type === 'tool_group' ||
        type === 'WEB_SEARCH' ||
        type === 'WEB_FETCH' ||
        type === 'read_group' ||
        type === 'command_group' ||
        type === 'subagent_group' ||
        (item.permissionStop === undefined && isImageGenerationItem(item)))
  };
}

/** Aggregate public records at their latest category position within Node-assigned processes. */
export function conversationDisplayItems(
  items: readonly ConversationItem[]
): readonly ConversationDisplayItem[] {
  const projected = items.flatMap((item): ConversationDisplayItem[] => {
    if (
      item.kind === 'assistant_message' &&
      !stringField(conversationPayload(item.payload) ?? {}, 'text').trim()
    )
      return [];
    if (item.kind === 'tool_call' && item.status === 'COMPLETED' && !item.permissionStop) {
      const presentation = conversationPayload(conversationPayload(item.payload)?.toolPresentation);
      if (presentation?.kind === 'EXTENSION' && presentation.name === 'file_delivery') {
        const ref = fileDeliverySchema.safeParse(presentation.data);
        if (ref.success) return [{ type: 'item', id: item.id, item, files: [ref.data] }];
      }
      if (presentation?.kind === 'EXTENSION' && presentation.name === 'mini_app_artifact') {
        const ref = miniAppArtifactSchema.safeParse(presentation.data);
        if (ref.success) return [{ type: 'item', id: item.id, item, miniApp: ref.data }];
      }
      if (presentation?.kind === 'EXTENSION' && presentation.name === 'sent_notification') {
        const notice = notificationInputSchema.safeParse(presentation.data);
        if (notice.success) return [{ type: 'item', id: item.id, item, notification: notice.data }];
      }
    }
    const type = groupType(item);
    if (type === 'reasoning_group') {
      const { text, preview } = reasoningData(item);
      return text.trim()
        ? [{ type, id: item.id, items: [item], text, preview, completed: true }]
        : [];
    }
    if (type === 'WEB_SEARCH' || type === 'WEB_FETCH')
      return [{ type: 'tool_group', webKind: type, id: item.id, items: [item] }];
    if (type !== undefined) return [{ type, id: item.id, items: [item] }];
    return [
      {
        type:
          item.permissionStop === undefined && isImageGenerationItem(item)
            ? 'image_generation'
            : 'item',
        id: item.id,
        item
      }
    ];
  });
  return aggregateConversationDisplayItems(projected);
}

/** Reuse single-item projections when combining records across process segments. */
export function aggregateConversationDisplayItems(
  projected: readonly ConversationDisplayItem[]
): readonly ConversationDisplayItem[] {
  const result: (ConversationDisplayItem | undefined)[] = [];
  const anchors = new Map<string, number>();
  let groupId: string | undefined;
  let collaborationAnchor: number | undefined;
  let taskListIndex: number | undefined;
  for (const entry of projected) {
    const item = 'items' in entry ? entry.items[0]! : entry.item;
    if (item.processGroup?.id !== groupId) {
      anchors.clear();
      collaborationAnchor = undefined;
      taskListIndex = undefined;
    }
    groupId = item.processGroup?.id;
    // Compact, independent tool rows and task lists do not split categories in the same process.
    if (
      groupId &&
      entry.type === 'item' &&
      item.permissionStop === undefined &&
      (item.kind === 'context_compaction' ||
        item.kind === 'todo_list' ||
        (item.kind === 'tool_call' && toolPresentation(item.payload) !== undefined))
    ) {
      if (item.kind === 'todo_list') {
        if (taskListIndex !== undefined) result[taskListIndex] = undefined;
        taskListIndex = result.length;
      }
      result.push(entry);
      continue;
    }
    if (!groupId || !('items' in entry)) {
      anchors.clear();
      result.push(entry);
      continue;
    }
    // Representation describes the source text, not a separate timeline category.
    const key = entry.type === 'tool_group' ? (entry.webKind ?? entry.type) : entry.type;
    // Standalone display rows can interrupt other categories, but not Agent collaboration.
    const index = entry.type === 'subagent_group' ? collaborationAnchor : anchors.get(key);
    const previous = index === undefined ? undefined : result[index];
    if (previous && 'items' in previous && index !== undefined) {
      const members = [...previous.items, ...entry.items];
      const merged =
        previous.type === 'reasoning_group' && entry.type === 'reasoning_group'
          ? {
              ...previous,
              items: members,
              text: `${previous.text}\n\n${entry.text}`,
              // A folded row describes the group; the live process preview still follows the latest record.
              preview:
                previous.preview?.representation === 'summary' &&
                entry.preview?.representation !== 'summary'
                  ? previous.preview
                  : selectReasoningPreview(previous.preview, entry.preview)
            }
          : { ...previous, items: members };
      result[index] = undefined;
      result.push(merged);
    } else {
      result.push(entry);
    }
    if (entry.type === 'subagent_group') collaborationAnchor = result.length - 1;
    else anchors.set(key, result.length - 1);
  }
  return result.filter((entry): entry is ConversationDisplayItem => entry !== undefined);
}

function previewLine(text: string): string {
  return text
    .trim()
    .split(/[\r\n]/u, 1)[0]!
    .trimEnd();
}

export function conversationCommandSummary(
  payload: unknown,
  mode: 'group' | 'item' = 'item'
): { text: string; monospace: boolean } {
  const value = conversationPayload(payload);
  if (!value) return { text: '', monospace: false };
  const presentation = conversationPayload(value.toolPresentation);
  const execution =
    presentation?.kind === 'EXECUTION' ? conversationPayload(presentation.execution) : undefined;
  if (execution?.kind === 'CONTROL') {
    if (execution.action === 'poll') {
      const source = conversationPayload(execution.source);
      const sourceText =
        source?.kind === 'SHELL' || source?.kind === 'CODE'
          ? rawTextField(source, 'text').trim()
          : '';
      const activity = stringField(value, 'waitActivity');
      const target = activity || sourceText || rawTextField(execution, 'targetId').trim();
      const text = translate('toolPresentation.executionWait', {
        target: target ? `<${mode === 'group' ? previewLine(target) : target}>` : ''
      }).trimEnd();
      return { text, monospace: !activity && !!target };
    }
    const toolName = stringField(execution, 'toolName');
    if (toolName) return { text: toolName, monospace: true };
  } else {
    const activity = stringField(value, 'activity');
    if (activity) return { text: activity, monospace: false };
    const command = stringField(value, 'command');
    if (command) return { text: command, monospace: true };
  }
  const hasDetail =
    mode === 'item' &&
    ((readToolOutput(value)?.blocks.some((block) => block.text.length > 0) ?? false) ||
      stringField(value, 'outputPreview').length > 0 ||
      stringField(value, 'cwd').length > 0 ||
      typeof value.exitCode === 'number');
  return {
    text: hasDetail ? translate('generated.conversationPresentation.commandExecution') : '',
    monospace: false
  };
}

export function conversationFileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

export type ConversationPreviewGroup = Extract<
  ConversationDisplayItem,
  {
    type:
      | 'reasoning_group'
      | 'command_group'
      | 'file_change_group'
      | 'tool_group'
      | 'read_group'
      | 'subagent_group';
  }
>;

/** Source order owns recency. Never substitute an older result or a message body for missing metadata. */
export function conversationGroupPreview(
  group: ConversationPreviewGroup,
  processPreview?: string
): string {
  const item = group.items.at(-1);
  if (!item) return '';
  const { payload, status } = item;
  const value = conversationPayload(payload);
  let text = '';
  switch (group.type) {
    case 'reasoning_group':
      text = group.preview?.text ?? '';
      break;
    case 'command_group':
      text = conversationCommandSummary(value, 'group').text;
      break;
    case 'tool_group': {
      const presentation = toolPresentation(payload);
      text =
        presentation?.kind === 'WEB_SEARCH'
          ? (presentation.query ?? '')
          : presentation?.kind === 'WEB_FETCH'
            ? toolPresentationText(payload, status)
            : value
              ? rawTextField(value, 'toolName')
              : '';
      break;
    }
    case 'read_group':
      text = conversationFileName(toolPresentationReadPaths(payload).at(-1) ?? '');
      break;
    case 'file_change_group': {
      const change = Array.isArray(value?.changes)
        ? conversationPayload(value.changes.at(-1))
        : undefined;
      if (change) text = conversationFileName(stringField(change, 'path'));
      break;
    }
    case 'subagent_group':
      text = conversationCollaborationEntry(item).title;
      break;
  }
  // Collaboration headings contain public names, not source excerpts. Let the row clip them visually.
  const line = group.type === 'subagent_group' ? text.trim() : previewLine(text);
  return line === processPreview?.trim() ? '' : line;
}

/** Group and row headings share public metadata. Message bodies belong only in expanded details. */
export function conversationCollaborationEntry(item: ConversationItem) {
  if (item.kind !== 'user_message') {
    return {
      item,
      title: conversationItemText(item.kind, item.payload, item.status),
      meta: toolPresentationStatus(item.status)
    };
  }
  const origin = composerMessagePresentation(item.payload).sessionOrigin;
  const relation =
    origin?.relation === 'parent' || origin?.relation === 'child' ? origin.relation : 'other';
  return {
    item,
    title: [translate('presentation.agentMessageReceived'), origin?.name].filter(Boolean).join(' '),
    meta: origin?.sessionId ? translate(`presentation.agentCollaborationSource.${relation}`) : ''
  };
}

export function conversationToolEntries(items: readonly ConversationItem[]): readonly {
  readonly id: string;
  readonly item: ConversationItem;
  readonly path?: string;
  readonly range?: string;
}[] {
  return items.flatMap((item) => {
    const paths = toolPresentationReadPaths(item.payload);
    return paths.length
      ? paths.map((path) => ({
          id: JSON.stringify([item.id, path]),
          item,
          path,
          range: toolPresentationReadRange(item.payload, path)
        }))
      : [{ id: item.id, item }];
  });
}

export function conversationReadFileCount(items: readonly ConversationItem[]): number {
  return items.reduce((count, item) => count + toolPresentationReadPaths(item.payload).length, 0);
}

export function conversationFileChangeEntries(
  items: readonly ConversationItem[]
): readonly FileChangeEntry[] {
  return items.flatMap((item) => {
    const value = conversationPayload(item.payload);
    const changes = value !== undefined && Array.isArray(value.changes) ? value.changes : [];
    return changes.flatMap((change, index) => {
      if (typeof change !== 'object' || change === null) return [];
      const record = change as Record<string, unknown>;
      const path = stringField(record, 'path');
      const changeKind = stringField(record, 'change');
      return path.length === 0
        ? []
        : [
            {
              path,
              change: changeKind,
              status: fileChangeStatus(changeKind),
              ...(typeof record.changeId === 'string' ? { sourceId: `${item.id}:${index}` } : {}),
              ...(typeof record.changeId === 'string' ? { changeId: record.changeId } : {}),
              ...(Number.isSafeInteger(record.additions) && (record.additions as number) >= 0
                ? { additions: record.additions as number }
                : {}),
              ...(Number.isSafeInteger(record.deletions) && (record.deletions as number) >= 0
                ? { deletions: record.deletions as number }
                : {}),
              ...(fileChangeDiffSchema.safeParse(record.diff).success
                ? { diff: fileChangeDiffSchema.parse(record.diff) }
                : {})
            } satisfies FileChangeEntry
          ];
    });
  });
}

function fileChangeStatus(change: string): string {
  const key = {
    ADDED: 'presentation.fileChangeAdded',
    MODIFIED: 'presentation.fileChangeModified',
    DELETED: 'presentation.fileChangeDeleted',
    RENAMED: 'presentation.fileChangeRenamed',
    COPIED: 'presentation.fileChangeCopied',
    TYPE_CHANGED: 'presentation.fileChangeTypeChanged'
  }[change];
  return key === undefined ? '' : translate(key);
}

export function composerMessageSource(
  input: ReturnType<typeof composerMessagePresentation>,
  ignoredSessionId?: string
) {
  const origin = input.sessionOrigin;
  if (
    origin !== undefined &&
    (ignoredSessionId === undefined || origin.sessionId !== ignoredSessionId)
  ) {
    if (origin.sessionId !== undefined && origin.name !== undefined)
      return {
        label: translate(
          origin.relation === undefined
            ? 'generated.conversationPresentation.messageFromSource'
            : {
                parent: 'generated.conversationPresentation.messageFromParentSession',
                child: 'generated.conversationPresentation.messageFromChildSession',
                descendant: 'generated.conversationPresentation.messageFromDescendantSession',
                other: 'generated.conversationPresentation.messageFromOtherSession'
              }[origin.relation],
          {
            name: origin.name
          }
        ),
        title: translate('generated.conversationPresentation.sessionSourceDetails', {
          sessionId: origin.sessionId
        })
      };
    return {
      label: translate('generated.conversationPresentation.messageFromMarctl'),
      title: undefined
    };
  }
  if (input.channel !== undefined)
    return {
      label: translate('generated.conversationPresentation.messageFromSource', {
        name: input.channel.name
      }),
      title: translate('generated.conversationPresentation.webShareSourceDetails')
    };
  return undefined;
}

export function composerMessageHeading(
  input: ReturnType<typeof composerMessagePresentation>,
  sessionId?: string,
  sharerName?: string
) {
  // Older Goal inputs can carry an origin pointing back to the receiving session.
  const source = composerMessageSource(input, input.goal === undefined ? undefined : sessionId);
  if (input.goal === undefined) {
    if (source !== undefined) return source;
    if (sharerName !== undefined) return { label: sharerName, title: undefined };
  }
  const labels: string[] = [];
  if (input.restarted) labels.push(translate('presentation.systemRestart'));
  if (input.scheduled) labels.push(translate('generated.automation.title'));
  if (input.goal === 'start')
    labels.push(translate('generated.conversationPresentation.goalStart'));
  if (input.goal === 'continue')
    labels.push(translate('generated.conversationPresentation.goalContinue'));
  if (source !== undefined) labels.push(source.label);
  return labels.length === 0 ? undefined : { label: labels.join(' · '), title: source?.title };
}

export function conversationItemLabel(kind: string, payload?: unknown): string {
  if (kind === 'user_message')
    return (
      composerMessageHeading(composerMessagePresentation(payload))?.label ??
      translate('generated.conversationPresentation.you')
    );
  if (kind === 'tool_call') {
    const value = conversationPayload(payload);
    const board = whiteboardOperation(value);
    if (board) return whiteboardOperationTitle(board);
    const title = toolPresentationTitle(payload);
    if (title) return title;
    if (value !== undefined && !isSubagentToolCall(value) && isImageGenerationPayload(value))
      return translate('presentation.imageGeneration');
    if (isSubagentToolCall(value)) return translate('generated.conversationPresentation.subagent');
  }
  return (
    {
      assistant_message: 'Agent',
      reasoning: translate('generated.conversationPresentation.reasoning'),
      plan: translate('generated.conversationPresentation.plan'),
      todo_list: translate('generated.conversationPresentation.taskList'),
      tool_call: translate('generated.conversationPresentation.tool'),
      command_execution: translate('generated.conversationPresentation.command'),
      file_change: translate('generated.conversationPresentation.fileChanges'),
      approval: translate('generated.conversationPresentation.confirmationRequired'),
      user_input_request: translate('generated.conversationPresentation.inputRequired'),
      context_compaction: translate('generated.conversationPresentation.contextCompaction'),
      unknown: translate('generated.conversationPresentation.agentEvent'),
      warning: translate('generated.conversationPresentation.notice'),
      error: translate('generated.conversationPresentation.error')
    }[kind] ?? ''
  );
}

export function conversationItemCopyText(
  kind: string,
  payload: unknown,
  status?: ConversationItem['status']
): string {
  return kind === 'user_message'
    ? composerMessageCopyText(payload)
    : conversationItemText(kind, payload, status);
}

export function conversationItemText(
  kind: string,
  payload: unknown,
  status?: ConversationItem['status']
): string {
  const value = conversationPayload(payload);
  if (value === undefined) return '';
  if (kind === 'user_message') {
    const input = composerMessagePresentation(payload);
    return input.restarted ? translate('presentation.systemRestartMessage') : input.text;
  }
  if (kind === 'reasoning') {
    return status === 'PENDING' || status === 'IN_PROGRESS'
      ? translate('generated.conversationPresentation.thinking')
      : translate('generated.conversationPresentation.thoughtCompleted');
  }
  if (kind === 'tool_call') {
    const board = whiteboardOperation(value);
    if (board) return whiteboardOperationTitle(board);
    const heading = subagentCallHeading(value);
    if (heading) return heading;
    if (isImageGenerationPayload(value))
      return imageGenerationStatus(status ?? 'COMPLETED', 'full');
    const toolName = stringField(value, 'toolName');
    const title = stringField(value, 'title');
    if (toolPresentation(payload)) return toolPresentationText(payload, status ?? 'COMPLETED');
    if (toolName.length > 0) return toolName;
    if (title.length > 0) return title;
    return stringField(value, 'namespace');
  }
  if (kind === 'command_execution') return conversationCommandSummary(value).text;
  if (kind === 'user_input_request') {
    const questions = Array.isArray(value.questions) ? value.questions : [];
    return questions.length === 0
      ? translate('generated.conversationPresentation.answersSubmitted')
      : translate('generated.conversationPresentation.questionsAwaitAnswers', {
          value0: questions.length
        });
  }
  if (kind === 'file_change') {
    const changes = Array.isArray(value.changes) ? value.changes : [];
    return changes.length === 0
      ? ''
      : translate('generated.conversationPresentation.fileChanges2', { value0: changes.length });
  }
  if (kind === 'todo_list') {
    const items = Array.isArray(value.items) ? value.items : [];
    return items.length === 0
      ? ''
      : translate('generated.conversationPresentation.taskListItems', { value0: items.length });
  }
  if (kind === 'plan') {
    const explanation = planExplanation(value);
    if (explanation.length > 0) return explanation;
    const steps = Array.isArray(value.steps) ? value.steps : [];
    return steps.length === 0
      ? ''
      : translate('generated.conversationPresentation.planItems', { value0: steps.length });
  }
  if (kind === 'context_compaction') {
    if (!showsContextCompaction(value, status)) return '';
    if (status === 'PENDING' || status === 'IN_PROGRESS') {
      if (value.stage === 'WAITING' || value.mode === 'BLOCKING')
        return translate('generated.conversationPresentation.contextCompactionRunning');
      return translate('nodeMessages.contextCompacting');
    }
    if (status === 'FAILED')
      return typeof value.code === 'string'
        ? translate('generated.conversationPresentation.contextCompactionFailed')
        : translate('generated.conversationPresentation.failed');
    if (status === 'CANCELLED' || status === 'INTERRUPTED')
      return typeof value.code === 'string'
        ? translate('generated.conversationPresentation.contextCompactionCancelled')
        : translate('generated.conversationPresentation.stopped');
    if (stringField(value, 'mode'))
      return translate('generated.conversationPresentation.contextCompacted');
    return stringField(value, 'summary') || translate('nodeMessages.contextCompacted');
  }
  if (kind === 'error') {
    const error = conversationErrorPresentation(payload);
    return (
      error.message ||
      error.code ||
      (error.httpStatus === null
        ? ''
        : translate('generated.conversationPresentation.httpStatus', {
            value0: error.httpStatus
          }))
    );
  }
  if (kind === 'unknown')
    return (
      stringField(value, 'label') ||
      translate('generated.conversationPresentation.unrecognizedAgentEvent')
    );
  for (const key of ['text', 'content', 'summary', 'message', 'command', 'reason']) {
    const text = stringField(value, key);
    if (text.length > 0) return text;
  }
  return '';
}

export function conversationItemDetail(kind: string, payload: unknown): string {
  const value = conversationPayload(payload);
  if (value === undefined) return '';
  if (kind === 'error') return '';
  if (kind === 'reasoning') return reasoningSections(value).join('\n\n');
  if (kind === 'tool_call' && isSubagentToolCall(value)) return subagentToolDetail(value);
  if (kind === 'tool_call' && toolPresentation(payload)) return toolPresentationDetails(payload);
  if (kind === 'tool_call') {
    const labels = conversationUiEnUS.presentation;
    const field = (label: string, text: string) => (text ? `${label}: ${text}` : '');
    return [
      !isSubagentToolCall(value) && stringField(value, 'title') !== stringField(value, 'toolName')
        ? field(labels.detail, stringField(value, 'title'))
        : '',
      field(labels.input, stringField(value, 'inputSummary')),
      value.inputTruncated === true ? translate('toolPresentation.detail.truncated') : '',
      toolOutputDetail(value),
      field(labels.progress, stringField(value, 'progressLabel')),
      field(labels.error, stringField(value, 'errorCode')),
      stringField(value, 'errorMessage')
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (kind === 'command_execution')
    return [
      stringField(value, 'command') ? `Command: ${stringField(value, 'command')}` : '',
      stringField(value, 'cwd') ? `Working directory: ${stringField(value, 'cwd')}` : '',
      value.output !== undefined
        ? toolOutputDetail(value)
        : rawTextField(value, 'outputPreview')
          ? `Output:\n${rawTextField(value, 'outputPreview')}`
          : '',
      typeof value.exitCode === 'number' ? `Exit code: ${value.exitCode}` : ''
    ]
      .filter(Boolean)
      .join('\n');
  if (kind === 'file_change')
    return (Array.isArray(value.changes) ? value.changes : [])
      .map((change) => {
        if (typeof change !== 'object' || change === null) return '';
        const item = change as Record<string, unknown>;
        const path = stringField(item, 'path');
        const status = stringField(item, 'change');
        return path.length === 0 ? '' : status.length === 0 ? path : `${status} · ${path}`;
      })
      .filter(Boolean)
      .join('\n');
  for (const key of ['outputPreview', 'outputSummary', 'inputSummary', 'reason', 'message']) {
    const text = stringField(value, key);
    if (text.length > 0 && text !== conversationItemText(kind, payload)) return text;
  }
  return '';
}

export interface ConversationErrorPresentation {
  readonly code: string;
  readonly httpStatus: number | null;
  readonly message: string;
}

export function conversationErrorPresentation(payload: unknown): ConversationErrorPresentation {
  const value = conversationPayload(payload);
  if (value === undefined) return { code: '', httpStatus: null, message: '' };
  const candidate = value.httpStatus;
  const httpStatus =
    typeof candidate === 'number' &&
    Number.isInteger(candidate) &&
    candidate >= 100 &&
    candidate <= 599
      ? candidate
      : null;
  const code = stringField(value, 'code');
  const message = stringField(value, 'message');
  return {
    code,
    httpStatus,
    message:
      code === 'subscription_sharing_usage_limit_exceeded'
        ? [translate('errors.subscription_sharing_usage_limit_exceeded'), message]
            .filter(Boolean)
            .join('\n')
        : message
  };
}

export function conversationErrorCodeVisible(error: ConversationErrorPresentation): boolean {
  return error.code.length > 0 && error.code !== `HTTP_${error.httpStatus}`;
}

export function isSubagentToolCall(value: Record<string, unknown> | undefined): boolean {
  return agentOperation(value) !== undefined || subagentOperation(value) !== undefined;
}

function isImageGenerationPayload(value: Record<string, unknown>): boolean {
  return value.toolCategory === 'IMAGE_GENERATION';
}

function subagentOperation(
  value: Record<string, unknown> | undefined
): 'START' | 'STATUS' | 'CANCEL' | 'MESSAGE' | 'RESUME' | undefined {
  const operation = value?.subagentOperation;
  return operation === 'START' ||
    operation === 'STATUS' ||
    operation === 'CANCEL' ||
    operation === 'MESSAGE' ||
    operation === 'RESUME'
    ? operation
    : undefined;
}

export function subagentOperationText(payload: unknown): string {
  const agent = agentOperation(payload);
  if (agent) return translate(`presentation.agentOperation.${agent.action}`);
  const value = conversationPayload(payload);
  const operation = subagentOperation(value);
  if (operation === undefined) return '';
  return translate(
    `presentation.subagentOperation.${operation === 'STATUS' && value?.subagentWait === true ? 'WAIT' : operation}`
  );
}

function subagentCallHeading(value: Record<string, unknown>): string {
  const agent = agentOperation(value);
  const action = agent?.action ?? legacySubagentAction(value);
  if (!action) return '';
  const context = agent ? agentOperationContext(agent) : legacySubagentTaskTitle(value);
  return [translate(`presentation.agentOperationShort.${action}`), context]
    .filter(Boolean)
    .join(' ');
}

function legacySubagentAction(value: Record<string, unknown>) {
  const operation = subagentOperation(value);
  if (!operation) return undefined;
  return {
    START: 'START',
    MESSAGE: 'SEND',
    CANCEL: 'STOP',
    RESUME: 'RESUME',
    STATUS: value.subagentWait === true ? 'WAIT' : 'VIEW'
  }[operation];
}

function subagentToolDetail(value: Record<string, unknown>): string {
  const detailField = (label: string, text: string) => (text ? `${label}: ${text}` : '');
  const operation = agentOperation(value);
  const latestMessage = conversationPayload(value.subagentLatestMessage);
  const phase = latestMessage === undefined ? '' : stringField(latestMessage, 'phase');
  return [
    detailField(conversationUiEnUS.toolPresentation.detail.tool, stringField(value, 'toolName')),
    detailField(conversationUiEnUS.presentation.operation, subagentOperationText(value)),
    ...agentOperationTargets(value).flatMap((target) => [
      detailField(
        conversationUiEnUS.presentation.task,
        'title' in target ? (target.title ?? '') : ''
      ),
      detailField(conversationUiEnUS.presentation.subagentId, target.agentId)
    ]),
    ...(operation
      ? []
      : [detailField(conversationUiEnUS.presentation.task, legacySubagentTaskTitle(value))]),
    detailField(conversationUiEnUS.presentation.model, stringField(value, 'subagentModelName')),
    detailField(conversationUiEnUS.presentation.modelId, stringField(value, 'subagentModelId')),
    detailField(
      conversationUiEnUS.presentation.reasoningEffort,
      stringField(value, 'subagentReasoningEffort')
    ),
    detailField(
      conversationUiEnUS.presentation.messagePhase,
      phase === 'commentary' || phase === 'final_answer'
        ? translate(`presentation.subagentMessagePhase.${phase}`)
        : ''
    ),
    detailField(
      conversationUiEnUS.presentation.latestMessage,
      latestMessage === undefined ? '' : stringField(latestMessage, 'text')
    ),
    latestMessage?.truncated === true
      ? detailField(conversationUiEnUS.presentation.truncated, translate('presentation.yes'))
      : '',
    detailField(conversationUiEnUS.presentation.input, stringField(value, 'inputSummary')),
    value.inputTruncated === true ? translate('toolPresentation.detail.truncated') : '',
    operation?.targetsTruncated
      ? detailField(conversationUiEnUS.presentation.truncated, translate('presentation.yes'))
      : '',
    toolOutputDetail(value, conversationUiEnUS.presentation.result),
    detailField(conversationUiEnUS.presentation.progress, stringField(value, 'progressLabel')),
    detailField(conversationUiEnUS.presentation.error, stringField(value, 'errorCode')),
    stringField(value, 'errorMessage')
  ]
    .filter(Boolean)
    .join('\n');
}

function agentOperationContext(agent: AgentOperationPresentation): string {
  // LIST targets are results, not the scope of the request.
  if (agent.action === 'LIST') return agent.scope ?? '';
  return (
    agent.targets
      .map((target) => target.title?.trim())
      .filter(Boolean)
      .join(', ') ||
    agent.detail?.title ||
    ''
  );
}

function legacySubagentTaskTitle(value: Record<string, unknown>): string {
  const toolName = rawTextField(value, 'toolName').trim();
  const title = rawTextField(value, 'title').trim();
  if (title.length > 0 && title.toLowerCase() !== toolName.toLowerCase()) return title;
  return '';
}

export interface TaskListEntry {
  readonly text: string;
  readonly status: string;
  readonly tone: 'todo' | 'in-progress' | 'done';
}

export function taskListItems(payload: unknown): readonly TaskListEntry[] {
  const items = conversationPayload(payload)?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [];
    const value = item as Record<string, unknown>;
    const text = stringField(value, 'text');
    return text.length === 0 ? [] : [{ text, ...taskListStatus(stringField(value, 'status')) }];
  });
}

function taskListStatus(status: string): Omit<TaskListEntry, 'text'> {
  if (status === 'IN_PROGRESS')
    return {
      status: translate('generated.conversationPresentation.taskStatusInProgress'),
      tone: 'in-progress'
    };
  if (status === 'COMPLETED')
    return {
      status: translate('generated.conversationPresentation.taskStatusDone'),
      tone: 'done'
    };
  return {
    status: translate('generated.conversationPresentation.taskStatusTodo'),
    tone: 'todo'
  };
}

// The expanded plan already shows its step count in the heading. Only render real prose below it.
export function planExplanation(payload: unknown): string {
  const plan = conversationPayload(payload);
  return plan ? stringField(plan, 'explanation') : '';
}

export function planSteps(
  payload: unknown
): readonly { readonly text: string; readonly status: string }[] {
  const steps = conversationPayload(payload)?.steps;
  if (!Array.isArray(steps)) return [];
  return steps.flatMap((step) => {
    if (typeof step !== 'object' || step === null) return [];
    const item = step as Record<string, unknown>;
    const text = stringField(item, 'text');
    return text.length === 0 ? [] : [{ text, status: stringField(item, 'status') }];
  });
}

export function approvalStatusLabel(status: Approval['status']): string {
  return {
    PENDING: translate('presentation.approvalPending'),
    APPROVED: translate('presentation.approvalApproved'),
    REJECTED: translate('presentation.approvalRejected'),
    EXPIRED: translate('presentation.approvalExpired'),
    WITHDRAWN: translate('presentation.approvalWithdrawn')
  }[status];
}

export function approvalToolLabel(approval: Approval): string {
  const payload = conversationPayload(approval.payload);
  for (const key of ['toolName', 'tool', 'method']) {
    const value = payload?.[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return translate('presentation.toolCall');
}

export function approvalDetail(approval: Approval): {
  readonly label: string;
  readonly text: string;
} {
  const payload = conversationPayload(approval.payload);
  const input = payload?.input ?? payload?.params ?? approval.payload;
  return runnerInputDetail(input);
}

export function approvalReason(approval: Approval): string {
  return stringField(conversationPayload(approval.payload) ?? {}, 'reason');
}

export function permissionStopDetail(item: ConversationItem): {
  readonly label: string;
  readonly text: string;
} {
  const payload = conversationPayload(item.payload);
  let input: unknown = payload;
  if (typeof payload?.inputSummary === 'string') {
    input = payload.inputSummary;
    try {
      input = JSON.parse(payload.inputSummary);
    } catch {
      /* Keep bounded text as supplied. */
    }
  }
  return runnerInputDetail(input);
}

function runnerInputDetail(input: unknown): { readonly label: string; readonly text: string } {
  const detail = runnerInputBody(input);
  const cwd = conversationPayload(input)?.cwd;
  const text =
    typeof cwd === 'string' && cwd.length > 0
      ? `${detail.text}\n\n${translate('presentation.workingDirectory')}: ${cwd}`
      : detail.text;
  return {
    ...detail,
    text:
      text.length > 64 * 1024
        ? `${text.slice(0, 64 * 1024)}\n${translate('presentation.truncated')}`
        : text
  };
}

function runnerInputBody(input: unknown): { readonly label: string; readonly text: string } {
  const record = conversationPayload(input);
  if (typeof record?.code === 'string')
    return { label: translate('permissionStop.code'), text: record.code };
  for (const key of ['command', 'cmd', 'commandLine', 'script']) {
    const command = record?.[key];
    if (typeof command === 'string' && command.trim().length > 0)
      return { label: translate('presentation.command'), text: command };
  }
  if (typeof input === 'string')
    return { label: translate('presentation.parameters'), text: input };
  try {
    return {
      label: translate('presentation.parameters'),
      text: JSON.stringify(input, null, 2) ?? ''
    };
  } catch {
    return {
      label: translate('presentation.parameters'),
      text: translate('presentation.unavailableParameters')
    };
  }
}

export function conversationApproval(item: ConversationItem): Approval | undefined {
  const payload = conversationPayload(item.payload);
  if (item.kind !== 'approval_request' || payload === undefined) return undefined;
  const approvalId = payload.approvalId;
  const approvalStatus = payload.approvalStatus;
  const expiresAt = payload.expiresAt;
  if (
    typeof approvalId !== 'string' ||
    !['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'WITHDRAWN'].includes(String(approvalStatus))
  )
    return undefined;
  return {
    id: approvalId,
    status: approvalStatus as Approval['status'],
    payload: payload.approval,
    expiresAt: typeof expiresAt === 'number' ? expiresAt : 0
  };
}

export { absoluteMessageTime } from './time-presentation.js';
