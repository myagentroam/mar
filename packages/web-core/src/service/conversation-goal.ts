import { computed, type Ref } from 'vue';
import { createRunnerInteractionService } from './runner-interaction-service.js';
import type { ConversationMessageInput, ConversationQueue } from '@myagentroam/protocol';
import type { RunnerCommand } from '../model/workbench.js';
import { translate } from './locale-preference-service.js';

/** Chat has one explicit command, not a Workspace profile or a general Slash dispatcher. */
function conversationGoalCommand(): RunnerCommand {
  return {
    id: 'goal',
    runner: 'mar-agent',
    label: '/goal',
    description: translate('runnerProfiles.goal'),
    inputHint: '/goal',
    source: 'MAR_RUNTIME',
    interaction: 'TOGGLE',
    available: true,
    reasonCode: null
  };
}
export function createConversationCommands(
  input: Ref<string>,
  draft: Readonly<Ref<boolean>>,
  queue: Readonly<Ref<ConversationQueue | undefined>>
) {
  const command = computed(conversationGoalCommand);
  const runner = createRunnerInteractionService({
    input,
    draftSessionOpen: draft,
    selectedSession: computed(() => ({
      commandStates: queue.value?.goal ? [queue.value.goal] : []
    })),
    profile: computed(() => ({ commands: [command.value] }))
  });
  function update(cursor: number) {
    runner.onInput(cursor);
    if (runner.pickerKind.value !== 'runner' || !runner.visibleCommands.value.length)
      runner.dismissPicker();
  }
  return { runner, update, command };
}
export function conversationGoalInput(
  prompt: string,
  pending: boolean
): Pick<ConversationMessageInput, 'prompt' | 'goal'> {
  const match = /^\/goal(?:\s+([\s\S]*))?$/u.exec(prompt.trim());
  if (!match) return pending ? { goal: 'start', prompt } : { prompt };
  const objective = match[1]?.trim();
  if (!objective) return { goal: 'begin', prompt: '/goal' };
  if (objective === '--clear') return { goal: 'clear', prompt: '/goal --clear' };
  return { goal: 'start', prompt: objective };
}
