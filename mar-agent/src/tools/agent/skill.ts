import type { ClientToolDefinition } from '../contracts.js';
import { AgentError } from '../../error.js';

import {
  agentSkillSource,
  skillLookupKey,
  skillContextKey,
  loadAgentSkill
} from '../../runtime/context/instructions.js';
import type { ToolRuntimeContext } from '../runtime-context.js';

export const skillToolDefinition: ClientToolDefinition = {
  name: 'skill_load',
  autoPermission: 'omit',
  allowedCallers: ['direct', 'programmatic'],
  parallelSafety: 'safe',
  description:
    'Load a Skill by its exact catalog name. Reuse the latest applicable <mar_skill> snapshot. Call again to check for changes; only changed guidance is appended. No setup call is required. Returns { success: true }; instructions are injected into the next eligible model request, not returned by the tool.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 196 }
    },
    required: ['name'],
    additionalProperties: false
  }
};

export async function executeSkill(arguments_: unknown, context: ToolRuntimeContext) {
  context.signal.throwIfAborted();
  if (arguments_ === null || typeof arguments_ !== 'object' || Array.isArray(arguments_))
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Skill input must be an object.');
  const input = arguments_ as Record<string, unknown>;
  if (
    typeof input.name !== 'string' ||
    input.name.length === 0 ||
    input.name.length > 196 ||
    Object.keys(input).some((key) => key !== 'name')
  )
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Skill input is invalid.');
  return deliverSkill(context, input.name);
}

export async function deliverSkill(context: ToolRuntimeContext, name: string, loader?: string) {
  context.signal.throwIfAborted();
  const skill = context.skills.get(skillLookupKey(name, loader));
  const group = skill?.source === 'host' ? undefined : skill?.catalog;
  if (!skill || group?.loader !== loader || name !== skill.name)
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Skill is not available.');
  if (!context.publishSkillContext)
    throw new AgentError('MAR_AGENT_TOOL_NOT_AVAILABLE', 'Skill context delivery is unavailable.');
  const content = await loadAgentSkill(skill);
  if (!content) throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Skill could not be loaded.');
  context.signal.throwIfAborted();
  await context.publishSkillContext(skillContextKey(skill) ?? skill.name, content, context.signal);
  const data = { success: true };
  return {
    content: JSON.stringify(data),
    data,
    eventData: { name: skill.name, description: skill.description, source: agentSkillSource(skill) }
  };
}
