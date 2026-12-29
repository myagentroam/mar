import { modelFields, modelRows } from '../util/model-fields.js';
import { isPlainRecord } from '../util/records.js';

/** Shared by the conversation tools and the corresponding workspace MCP endpoints. */
export function goalModelResult(value: unknown) {
  return modelFields(value, [
    'id',
    'revision',
    'objective',
    'status',
    'turns',
    'retryRequired',
    'elapsedWallMs'
  ]);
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
