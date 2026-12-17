import type { ClientToolDefinition } from './contracts.js';

import { applyPatchToolDefinition } from './local/apply-patch.js';
import { codeExecWaitToolDefinition, codeModeToolDefinition } from './code-mode/index.js';
import type { ToolExecutionResult } from './contracts.js';
import { execToolDefinition, execWaitToolDefinition } from './local/exec.js';
import { executeQuestion, questionToolDefinition } from './agent/question.js';
import { readToolDefinition } from './local/read.js';
import type { ToolRuntimeContext } from './runtime-context.js';
import { executeSkill, skillToolDefinition } from './agent/skill.js';
import { executeTodo, todoToolDefinition } from './agent/todo-tool.js';
import { executeToolSearch, toolSearchToolDefinition } from './mcp/tool-search.js';
import { viewImageToolDefinition } from './local/view-image.js';
import { executeSleep, sleepToolDefinition } from './agent/sleep.js';
import { executeThought, thoughtToolDefinition } from './agent/thought.js';

import { audioRead, videoRead, viewVideoWithAudio, runMedia } from './local/media.js';
export const BUILTIN_TOOL_DEFINITIONS: readonly ClientToolDefinition[] = [
  skillToolDefinition,
  toolSearchToolDefinition,
  readToolDefinition,
  viewImageToolDefinition,
  audioRead,
  videoRead,
  viewVideoWithAudio,
  execToolDefinition,
  execWaitToolDefinition,
  codeModeToolDefinition,
  codeExecWaitToolDefinition,
  applyPatchToolDefinition,
  questionToolDefinition,
  todoToolDefinition,
  thoughtToolDefinition,
  sleepToolDefinition
];

type RuntimeHandler = (
  arguments_: unknown,
  context: ToolRuntimeContext,
  callId: string
) => Promise<ToolExecutionResult>;

export const AGENT_TOOL_HANDLERS: ReadonlyMap<string, RuntimeHandler> = new Map<
  string,
  RuntimeHandler
>([
  [skillToolDefinition.name, executeSkill],
  ['sleep', executeSleep],
  [audioRead.name, (args, ctx) => runMedia('audio_read', args, ctx)],
  [videoRead.name, (args, ctx) => runMedia('video_read', args, ctx)],
  [viewVideoWithAudio.name, (args, ctx) => runMedia('view_video', args, ctx)],
  ['tool_search', executeToolSearch],
  ['todo', executeTodo],
  [thoughtToolDefinition.name, executeThought],
  ['question', executeQuestion]
]);
