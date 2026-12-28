export const notificationsZhCN = {
  activityCenter: {
    downloading: '正在下载',
    preparing: '正在准备分享',
    downloadActive: '正在下载「{name}」',
    downloadPreparing: '正在准备下载',
    downloadHandoff: '「{name}」已交给浏览器下载',
    sent: '传输完成',
    ready: '可分享',
    share: '分享',
    shareReady: '文件已就绪，请在「会话与通知」中分享。',
    shareUnavailable: '此文件暂时无法分享，请下载后用其他应用打开。',
    transferFailed: '传输失败，请在「会话与通知」中重试。',
    failed: '传输失败',
    transferCount: '文件传输：{count}',

    dismissBlocked: '请先完成当前操作，再重试跳转。',
    title: '会话与通知',
    shortcut: '会话与通知（Ctrl/Cmd+Shift+E）',
    activeTaskCount: '活动任务：{count}',
    unreadCount: '{count} 条未读通知'
  },
  workbenchNotificationCenter: {
    showFullText: '展开全文',
    collapseText: '收起',
    recentSessions: '最近运行',
    recentSessionsShortcut: '最近运行（Ctrl/Cmd+Shift+E）',
    noRecentSessions: '暂无最近运行',
    recentSessionsCount: '{count} 个进行中的会话',
    webPush: {
      title: '离线推送',
      summary: '所有设备上的工作台都离线时，向当前设备发送通知。实际送达受浏览器和系统限制。',
      generic: { title: 'MyAgentRoam', body: '打开工作台查看通知。' },
      loading: '正在检查离线推送…',
      unsupported: '当前浏览器环境不支持离线推送。',
      systemDisabled: '管理员未开启离线推送。',
      serverUnavailable: '服务器尚未配置离线推送，请联系管理员。',
      actionRequired: '请为当前浏览器启用离线推送；iOS 请从主屏幕打开应用。',
      ready: '当前浏览器离线推送已就绪，不保证送达。',
      disabled: '当前浏览器离线推送已关闭。',
      unavailable: '离线推送同步失败，请登录后重试；关闭后本地仍会隐藏账号内容。',
      enable: '启用离线推送',
      retry: '重试离线推送'
    },
    webPushConfiguration: {
      title: 'Web Push 离线推送',
      description:
        '允许用户为移动端开启离线推送。同一账号任意工作台连接在线时不发送 Push；不影响站内通知或邮件。实际送达受浏览器、系统和网络限制。'
    },
    sessionSource: '会话：{name}',
    preferences: {
      title: '通知偏好',
      summary: '通知始终保留在站内，邮件和推送仅在离线时发送。',
      channel: '离线接收方式',
      inApp: '仅站内',
      email: '邮件',
      push: '推送',
      saved: '已保存通知偏好。',
      retry: '重试',
      loading: '正在加载通知偏好…'
    },
    systemNotifications: {
      title: '系统通知',
      summary: '工作台在后台时，提醒新通知。',
      denied: '通知权限已被拒绝，请在浏览器通知设置中允许当前网站。',
      unsupported: '当前浏览器不支持通过 Service Worker 显示系统通知。',
      unavailable: '系统通知暂不可用，请刷新页面后重试。'
    },
    workSource: '工作',
    chatSource: '对话',
    completedToday: '今天 {time}',
    recentConversationTitle: '对话：{title}',
    recentRunTitle: '{value0}: {value1}',
    runningElapsed: '已运行 {duration} · {startedAt} 启动',
    runAttention: { approval: '待审批', userInput: '待回答', both: '待处理' },
    notificationLabel: {
      notice: '通知',
      approval: '审批请求',
      userInput: '回答请求',
      reviewRequested: '请留意',
      urgent: '紧急'
    },
    runStatus: {
      RUNNING: '运行中',
      CANCELLING: '停止中',
      SUCCEEDED: '已完成',
      FAILED: '失败',
      CANCELLED: '已取消',
      INTERRUPTED: '已中断'
    }
  },
  generated: {
    workspaceUploadService: {
      uploading: '上传中',
      uploadingDirect: '点对点直连上传',
      uploadingServer: 'Server 中继上传',
      queued: '排队中',
      completed: '已完成',
      canceled: '已取消',
      interrupted: '已中断',
      failed: '失败',
      selectTheOriginalFileWithTheSame: '请选择与中断任务同名且大小相同的原文件'
    },
    workbenchNotificationService: {
      fileUploadFailed: '文件上传失败',
      fileUploadCompleted: '文件上传完成',
      uploadingFile: '文件上传中',
      runCompleted: '运行已完成',
      runFailed: '运行失败',
      runCancelled: '运行已取消',
      runInterrupted: '运行已中断',
      clickToOpenTheRelatedSession: '点击查看相关会话。',
      approvalRequired: '需要审批',
      theAgentIsWaitingForYourConfirmation: 'Agent 正等待你的确认。',
      planReadyToImplement: '计划可实施',
      openTheSessionToViewTheImplementation: '点击打开会话并查看执行入口。',
      yourAnswerIsRequired: '需要你的回答',
      theAgentIsWaitingForYourAnswer: 'Agent 正等待你的回答。',
      session: '会话：{value0} · {value1}'
    },
    workbenchNotificationCenter: {
      openNotificationCenter: '打开通知中心',
      notificationCenter: '通知中心',
      notifications: '通知',
      markAllRead: '全部标记已读',
      clearAll: '清空全部',
      fileTransfers: '文件传输',
      resume: '恢复',
      retry: '重试',
      delete: '删除 {value0}',
      cancel: '取消',
      noNotifications: '暂无通知',
      unread: '未读',
      deleteNotification: '删除通知 {value0}'
    }
  }
} as const;
