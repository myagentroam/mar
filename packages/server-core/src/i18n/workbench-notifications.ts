export const workbenchNotificationMessages = {
  'zh-CN': {
    goal: {
      stopped: '目标已终止',
      reason: (code: string) =>
        `重试后仍无法准备运行环境${code === 'CONNECTOR_VERSION_UNAVAILABLE' ? '：连接器版本不可用' : ''}（${code}）。`
    },
    approval: { title: '需要确认', detail: '请打开' },
    plan: { title: '计划可实施', detail: '请打开' },
    userInput: { title: '需要你的回答', detail: '请打开' },
    schedule: {
      completed: '定时任务已完成',
      taskDetail: '请打开定时任务查看',
      skipped: { title: '定时任务已跳过', detail: '请打开会话查看记录' },
      failed: { title: '定时任务运行失败', detail: '请打开会话查看记录' },
      proposal: { title: '定时任务有待确认修改', detail: '请打开会话查看' }
    },
    run: {
      succeeded: '运行已完成',
      failed: '运行失败',
      cancelled: '运行已取消',
      interrupted: '运行已中断',
      conversationDetail: '点击查看对话。',
      sessionDetail: '点击查看相关会话。',
      separator: '，'
    },
    titleSeparator: '：'
  },
  'en-US': {
    goal: {
      stopped: 'Goal stopped',
      reason: (code: string) =>
        `Run preparation failed after retries${code === 'CONNECTOR_VERSION_UNAVAILABLE' ? ': connector version unavailable' : ''} (${code}).`
    },
    approval: { title: 'Approval required', detail: 'open it.' },
    plan: { title: 'Plan ready to implement', detail: 'open it.' },
    userInput: { title: 'Your answer is required', detail: 'open it.' },
    schedule: {
      completed: 'Scheduled task completed',
      taskDetail: 'open the scheduled task for details.',
      skipped: { title: 'Scheduled task skipped', detail: 'open the session for details.' },
      failed: { title: 'Scheduled task failed', detail: 'open the session for details.' },
      proposal: { title: 'Scheduled task edit proposed', detail: 'open the session to review it.' }
    },
    run: {
      succeeded: 'Run completed',
      failed: 'Run failed',
      cancelled: 'Run cancelled',
      interrupted: 'Run interrupted',
      conversationDetail: 'Open the conversation.',
      sessionDetail: 'Open the related session.',
      separator: '. '
    },
    titleSeparator: ': '
  }
} as const;
