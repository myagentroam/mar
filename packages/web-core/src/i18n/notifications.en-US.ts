export const notificationsEnUS = {
  activityCenter: {
    downloading: 'Downloading',
    preparing: 'Preparing to share',
    downloadActive: 'Downloading {name}',
    downloadPreparing: 'Preparing to download',
    downloadHandoff: 'Sent {name} to your browser for download',
    sent: 'Transfer complete',
    ready: 'Ready to share',
    share: 'Share',
    shareReady: 'File ready. Open Sessions & notifications to share it.',
    shareUnavailable: 'Cannot share this file. Download it and open it in another app.',
    transferFailed: 'Transfer failed. Retry in Sessions & notifications.',
    failed: 'Transfer failed',
    transferCount: 'File transfers: {count}',

    dismissBlocked: 'Finish the current action, then try opening the target again.',
    title: 'Sessions & notifications',
    shortcut: 'Sessions & notifications (Ctrl/Cmd+Shift+E)',
    activeTaskCount: 'Active tasks: {count}',
    unreadCount: '{count} unread notifications'
  },
  workbenchNotificationCenter: {
    showFullText: 'Show full text',
    collapseText: 'Collapse',
    recentSessions: 'Recent Runs',
    recentSessionsShortcut: 'Recent Runs (Ctrl/Cmd+Shift+E)',
    noRecentSessions: 'No recent runs',
    recentSessionsCount: '{count} active sessions',
    webPush: {
      title: 'Offline Push',
      summary:
        'Receive notifications on this device when all your workbenches are offline. Delivery depends on your browser and system.',
      generic: { title: 'MyAgentRoam', body: 'Open Console to check your notifications.' },
      loading: 'Checking offline Push availability…',
      unsupported: 'Offline Push is not supported in this browser environment.',
      systemDisabled: 'Offline Push is disabled by the administrator.',
      serverUnavailable:
        'This Server is not configured for offline Push. Contact your administrator.',
      actionRequired:
        'Enable offline Push for this browser. On iOS, open the app from the Home Screen.',
      ready: 'Offline Push is ready for this browser. Delivery is best effort.',
      disabled: 'Offline Push is disabled for this browser.',
      unavailable:
        'Offline Push could not be synchronized. Retry while signed in; disabling still hides account content locally.',
      enable: 'Enable offline Push',
      retry: 'Retry offline Push'
    },
    webPushConfiguration: {
      title: 'Web Push notifications',
      description:
        'Let users enable offline Push on mobile devices. Any online workbench connection suppresses Push for that account, without affecting in-app notifications or email. Delivery depends on the browser, operating system, and network.'
    },
    sessionSource: 'Session: {name}',
    preferences: {
      title: 'Notification preferences',
      summary:
        'Notifications always appear in the workbench. Email and Push are for offline use only.',
      channel: 'Offline delivery',
      inApp: 'In-app only',
      email: 'Email',
      push: 'Push',
      saved: 'Preferences saved.',
      retry: 'Retry',
      loading: 'Loading notification preferences…'
    },
    systemNotifications: {
      title: 'System notifications',
      summary: 'Show new notifications while the workbench is in the background.',
      denied: 'Notifications are blocked. Allow this site in your browser notification settings.',
      unsupported: 'This browser does not support system notifications with a Service Worker.',
      unavailable: 'System notifications are unavailable. Reload the page and try again.'
    },
    workSource: 'Work',
    chatSource: 'Chat',
    completedToday: 'Today {time}',
    recentConversationTitle: 'Chat: {title}',
    recentRunTitle: '{value0}: {value1}',
    runningElapsed: 'Running for {duration} · Started {startedAt}',
    runAttention: {
      approval: 'Approval',
      userInput: 'Answer',
      both: 'Pending'
    },
    notificationLabel: {
      notice: 'Notification',
      approval: 'Approval',
      userInput: 'Question',
      reviewRequested: 'Attention',
      urgent: 'Urgent'
    },
    runStatus: {
      RUNNING: 'Running',
      CANCELLING: 'Stopping',
      SUCCEEDED: 'Completed',
      FAILED: 'Failed',
      CANCELLED: 'Canceled',
      INTERRUPTED: 'Interrupted'
    }
  },
  generated: {
    workspaceUploadService: {
      uploading: 'Uploading',
      uploadingDirect: 'Uploading over a peer-to-peer connection',
      uploadingServer: 'Uploading through Server relay',
      queued: 'Queued',
      completed: 'Completed',
      canceled: 'Canceled',
      interrupted: 'Interrupted',
      failed: 'Failed',
      selectTheOriginalFileWithTheSame:
        'Select the original file with the same name and size as the interrupted upload.'
    },
    workbenchNotificationService: {
      fileUploadFailed: 'File upload failed',
      fileUploadCompleted: 'File upload completed',
      uploadingFile: 'Uploading file',
      runCompleted: 'Run completed',
      runFailed: 'Run failed',
      runCancelled: 'Run canceled',
      runInterrupted: 'Run interrupted',
      clickToOpenTheRelatedSession: 'Click to open the related session.',
      approvalRequired: 'Approval required',
      theAgentIsWaitingForYourConfirmation: 'The Agent is waiting for your confirmation.',
      planReadyToImplement: 'Plan ready to implement',
      openTheSessionToViewTheImplementation: 'Open the session to view the implementation action.',
      yourAnswerIsRequired: 'Your answer is required',
      theAgentIsWaitingForYourAnswer: 'The Agent is waiting for your answer.',
      session: 'Session: {value0} · {value1}'
    },
    workbenchNotificationCenter: {
      openNotificationCenter: 'Open notification center',
      notificationCenter: 'Notification center',
      notifications: 'Notifications',
      markAllRead: 'Mark all as read',
      clearAll: 'Clear all',
      fileTransfers: 'File transfers',
      resume: 'Resume',
      retry: 'Retry',
      delete: 'Delete {value0}',
      cancel: 'Cancel',
      noNotifications: 'No notifications',
      unread: 'Unread',
      deleteNotification: 'Delete notification {value0}'
    }
  }
} as const;
