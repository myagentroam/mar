import { modelFields, modelRows } from '../util/model-fields.js';
import { isPlainRecord } from '../util/records.js';

export const goalToolDescriptions = {
  get: 'Read the current Goal and its status.',
  update: 'Report that the Goal is complete or blocked.',
  newBlocker:
    'Set true if the obstacle has changed or you made progress since the previous blocked report.'
};

/** Shared by the conversation tools and the corresponding workspace MCP endpoints. */
export function goalModelResult(value: unknown, action: 'get' | 'update' = 'get') {
  const result = modelFields(value, ['id', 'revision', 'objective', 'status', 'elapsedWallMs']);
  if (typeof result['elapsedWallMs'] === 'number') {
    result['instruction'] =
      'Summarize the final status, work, verification and remaining issues. Report elapsedWallMs as a readable duration, including waits and retries through this update, not just execution time.';
  } else if (action === 'update' && result['status'] === 'active') {
    result['instruction'] =
      'The Goal is still active. If no further work is possible, end your response. The system will retry automatically. Do not report the same blocker again until then.';
  }
  return result;
}

function taskSummary(task: unknown) {
  return modelFields(task, ['taskId', 'revision', 'nextRunAt', 'name', 'state']);
}

export function scheduleModelResult(action: string, value: unknown) {
  if (!isPlainRecord(value)) return {};
  switch (action) {
    case 'list':
      return { items: modelRows(value.items, taskSummary), ...modelFields(value, ['nextCursor']) };
    case 'runs':
      return {
        items: modelRows(value.items, (row) =>
          modelFields(row, ['dueAt', 'state', 'startedAt', 'endedAt', 'reason', 'runId'])
        ),
        ...(value.nextBefore !== undefined
          ? { nextBefore: modelFields(value.nextBefore, ['dueAt', 'occurrenceId']) }
          : {})
      };
    case 'get':
      return {
        ...taskSummary(value),
        ...modelFields(value, ['objective', 'timezone']),
        triggers: modelRows(value.triggers, (trigger) => {
          const fields = modelFields(trigger, ['kind', 'time', 'date']);
          for (const key of ['minutes', 'weekdays', 'monthDays']) {
            const numbers = trigger[key];
            if (Array.isArray(numbers)) fields[key] = numbers.filter(Number.isInteger);
          }
          return fields;
        })
      };
    default:
      return modelFields(value, [
        'taskId',
        'revision',
        'nextRunAt',
        'timezone',
        'enabled',
        'status',
        'proposalId',
        'baseRevision'
      ]);
  }
}
