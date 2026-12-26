export const watchEnvelope = (event) => JSON.stringify({ type: 'watch.event', event });

export const env = {
  MAR_CTL_CONTEXT_REQUIRED: '1',
  MAR_CTL_SERVER_URL: 'https://server.test',
  MAR_CTL_USER_TOKEN: `marctl_user_e30.${'x'.repeat(43)}`,
  MAR_CTL_SESSION_ID: 'source'
};

export const triggers = [
  { kind: 'daily', time: '09:00' },
  { kind: 'weekly', time: '10:30', weekdays: [1, 5] },
  { kind: 'monthly', time: '12:00', monthDays: [1, 31] },
  { kind: 'once', date: '2035-02-12', time: '14:30' }
];

export const scheduleCreate = [
  'schedule',
  'create',
  '--name',
  'Build',
  '--triggers-file',
  '-',
  '-m',
  'Check build'
];
