const messageOptions = ['message', 'message-file'];
const dispatchOptions = [...messageOptions, 'client-message-id', 'request-id'];
export const workTarget = ['node', 'workspace'];
// Routing and context are properties of an action, not of a client environment.
export const commands = {
  list: {
    target: 'workspace',
    network: true,
    options: ['scope', 'query', 'limit', 'cursor', 'all']
  },
  view: { target: 'current', network: true, options: ['questions'] },
  stop: { target: 'explicit', network: true, write: true, options: ['run'] },
  'goal.get': { target: 'explicit', options: [] },
  'goal.set': { target: 'explicit', write: true, options: messageOptions },
  'goal.clear': { target: 'explicit', write: true, options: [] },
  'approval.decide': { target: 'explicit', write: true, options: ['run', 'approval', 'decision'] },
  'approval.show': { target: 'explicit', options: ['run', 'approval'] },
  'question.answer': {
    target: 'explicit',
    write: true,
    options: ['run', 'question', ...messageOptions]
  },
  current: { target: 'workspace', options: [] },
  graph: { target: 'current', options: ['limit'] },
  show: { target: 'current', options: [] },
  history: {
    target: 'current',
    options: [
      'cursor',
      'message-ref',
      'page',
      'turn',
      'cite',
      'input',
      'runner',
      'limit',
      'segment-id',
      'item-id',
      'query'
    ]
  },
  start: {
    target: 'workspace',
    network: true,
    write: true,
    options: [
      'runner',
      'model-id',
      'effort',
      'title',
      ...dispatchOptions,
      'wake',
      'reason',
      'relation',
      'parent',
      'goal',
      'clear-goal'
    ]
  },
  config: { target: 'current', write: true, options: ['model-id', 'effort'] },
  rename: { target: 'current', write: true, options: ['title'] },
  'prompt.get': { target: 'current', options: [] },
  'prompt.set': { target: 'current', write: true, options: ['message', 'message-file'] },
  'prompt.clear': { target: 'current', write: true, options: [] },
  'schedule.list': { target: 'workspace', options: ['cursor', 'limit', 'session'] },
  'schedule.get': { target: 'workspace', options: ['task'] },
  'schedule.runs': { target: 'workspace', options: ['task', 'page'] },
  'schedule.create': {
    target: 'workspace',
    write: true,
    options: [
      'name',
      'triggers-file',
      'session',
      'runner',
      'model-id',
      'effort',
      'message',
      'message-file'
    ]
  },
  'schedule.update': {
    target: 'workspace',
    write: true,
    options: ['task', 'name', 'triggers-file', 'message', 'message-file', 'expected-revision']
  },
  send: {
    target: 'explicit',
    network: true,
    write: true,
    options: [
      ...dispatchOptions,
      'steer',
      'queue',
      'wake',
      'reason',
      'goal',
      'clear-goal',
      'approval',
      'decision'
    ]
  },
  wait: {
    target: 'optional',
    network: true,
    options: ['timeout', 'wait-for', 'mode', 'agent', 'run', 'until']
  }
};
