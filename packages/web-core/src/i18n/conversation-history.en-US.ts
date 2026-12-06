export const conversationHistoryEnUS = {
  generated: {
    workbenchConversationPagingService: {
      unableToLoadEarlierConversationHistory:
        'Unable to load earlier conversation history: {value0}'
    },
    conversationHistory: {
      segmentExceedsBrowserHistoryLimit:
        'Some content in this segment is not shown because it exceeds the browser’s history limit.',
      recordTextStartTruncatedInBrowser:
        'This record is too long. The browser shows only the end of its text.'
    }
  }
} as const;
