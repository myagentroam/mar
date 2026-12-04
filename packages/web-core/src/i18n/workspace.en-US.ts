export const workspaceEnUS = {
  collaboration: {
    title: 'Collaboration network',
    entry: 'View collaboration network',
    current: 'Current session',
    relationships: 'Session relationships',
    viewMode: 'Collaboration network view',
    runningOnly: 'Running only',
    viewAll: 'View all',
    runningCount: 'Running · {count}',
    loadedRunningCount: 'Loaded running sessions · {count}',
    runningUnknown: 'Running status unknown',
    parentEdge: 'Parent–child',
    sharingEdge: 'Shared collaboration whiteboard',
    sharingRelation: '{owner} shares a collaboration whiteboard with {follower}',
    childRelation: 'Child session: {title}',
    parentRelation: 'Parent session: {title}',
    sharesWith: 'Shares a collaboration whiteboard with {title}',
    followsBoard: 'Follows the collaboration whiteboard of {title}',
    viewControls: 'Canvas controls',
    canvasHint:
      'Use the arrow keys to pan, plus or minus to zoom, or Home to locate the current session. Select a session for its latest message, or a dashed line for its shared whiteboard.',
    zoom: 'Zoom',
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    fit: 'Fit network',
    locate: 'Locate',
    loading: 'Loading collaboration network',
    missing: 'This session is no longer available.',
    unavailable: 'Unable to synchronize the collaboration network.',
    truncated: 'This network exceeds the display limit. Some sessions or connections are omitted.',
    noRelationships: 'No session relationships to show.',
    inspectorMode: 'Collaboration details view',
    recentMessage: 'Latest message',
    messageLoading: 'Loading latest message',
    messageUnavailable: 'Unable to read the latest message.',
    emptyMessage: 'This session has no Agent replies yet.',
    messageOutsideWindow:
      'No Agent reply in the recent history. Open the session to see earlier messages.',
    whiteboard: 'Collaboration whiteboard',
    ownBoard: 'Own',
    followedBoard: 'Followed',
    showOwnBoard: 'View own whiteboard',
    showFollowedBoard: 'View followed whiteboard',
    running: 'Running',
    runningCollaborators: 'Other sessions in this collaboration network are running',
    sessionActions: 'Session actions: {title}',
    boardLoading: 'Loading collaboration whiteboard',
    boardUnavailable: 'Unable to read this collaboration whiteboard.',
    emptyBoard: 'This collaboration whiteboard is empty.',
    noBoard: 'This session does not support collaboration whiteboards.',
    recentChanges: 'Recent changes',
    changeAdd: 'Added entry',
    changeUpdate: 'Updated entry',
    changeDelete: 'Deleted entry',
    changeClear: 'Cleared whiteboard',
    changeEntryNotRetained: 'Entry was removed in this change',
    changeContentTruncated: 'Content preview truncated',
    changeOperationsOmitted: '{count} more operations not shown'
  },
  sessionGroups: {
    tree: 'View session tree',
    treeUnavailable: 'Session tree synchronization is unavailable.',
    retry: 'Retry',
    parent: 'Parent session',
    noDescendants: 'No child sessions',
    actions: 'Session actions',
    openAside: 'Open Aside',
    openMain: 'Open Main',
    inMain: 'Main',
    inActiveAside: 'Active Aside',
    inAside: 'Open in Aside',
    activeDescendants: '{count} active child sessions',
    treeSyncUnavailable: 'Child session activity is unavailable',
    statusRUNNING: 'Running',
    statusSLEEPING: 'Sleeping',
    statusIDLE: 'Idle',
    treeTruncated: 'The tree is limited to 100 sessions.',
    label: 'Session groups',
    main: 'Main Sessions',
    child: 'Child Sessions',
    mainTab: 'Main',
    childTab: 'Child',
    unread: 'Unread',
    running: '{count} running sessions',
    emptyMain: 'No main sessions',
    emptyChild: 'No child sessions',
    noResults: 'No matching sessions',
    move: 'Move to Main Sessions',
    confirm: 'Move',
    cancel: 'Cancel',
    description:
      "This only clears the session's group relationship with its parent and moves it to Main Sessions. Its history, active runs, and queue are preserved. Relationships of its own child sessions are unchanged.",
    moved: 'Moved to Main Sessions',
    failed: 'Unable to move the session: {reason}'
  },
  generated: {
    sessionPrompt: {
      title: 'Session Prompt',
      description:
        'Appended after your personal instructions for this session. Changes apply from the next execution, including queued messages and Goal continuation. They do not remove instructions already in the conversation history.',
      placeholder: 'Enter session-specific instructions. Leave blank and save to clear.',
      tooLong: 'Session Prompt cannot exceed 20,000 characters.',
      cancel: 'Cancel',
      save: 'Save'
    },
    workspaceRegistrationPicker: {
      enterADirectoryName: 'Enter a directory name',
      enterASingleDirectoryNameWithoutPath: 'Enter a single directory name without path separators',
      goToParentDirectory: 'Go to parent directory',
      goToParentDirectory2: 'Go to parent directory',
      up: 'Up',
      roots: 'Roots',
      currentDirectory: 'Current Directory',
      refreshDirectory: 'Refresh directory',
      refreshDirectory2: 'Refresh directory',
      newDirectory: 'New directory',
      selectCurrentDirectory: 'Select current directory',
      pending: 'Pending',
      cancelNewDirectory: 'Cancel new directory',
      cancelNewDirectory2: 'Cancel new directory',
      outsideAllowedRoots: 'Outside Allowed Roots',
      open: 'Open {value0}',
      open2: 'Open {value0}',
      loadingAllowedRoots: 'Loading allowed roots…',
      selectADirectoryToRegister: 'Select a directory to register.',
      onlyTheFirst200ChildDirectoriesAre: 'Only the first 200 child directories are shown.',
      selected: 'Selected:',
      createAndRegister: 'Create and register',
      registerWorkspace: 'Register Workspace',
      newDirectory2: 'New Directory',
      directoryName: 'Directory Name',
      enterADirectoryName2: 'Enter a directory name',
      cancel: 'Cancel',
      confirm: 'Confirm'
    },
    workspaceRegistrationService: {
      unableToLoadAvailableDirectories: 'Unable to load available directories: {value0}',
      aDirectoryWithThisNameAlreadyExists:
        'A directory with this name already exists. Choose another name.',
      theDirectoryNameIsInvalidEnterA:
        'The directory name is invalid. Enter a single directory name.',
      theSelectedDirectoryIsOutsideTheWorkspace:
        'The selected directory is outside the workspace roots allowed by the node.',
      unableToRegisterTheWorkspace: 'Unable to register the workspace: {value0}'
    },
    workspaceSessionService: {
      unableToLoadMoreSessions: 'Unable to load more sessions: {value0}',
      unableToSynchronizeSessions: 'Unable to synchronize sessions: {value0}'
    },
    workbenchWorkspaceSelectionService: {
      thisWorkspaceIsNoLongerInThe:
        'This workspace is no longer in the target node snapshot and cannot be opened.',
      unableToLoadWorkspace: 'Unable to load the workspace: {value0}',
      thisWorkspaceIsNoLongerInThe2:
        'This workspace is no longer in the target node snapshot and cannot be opened.',
      unableToRefreshNodeWorkspaces: 'Unable to refresh node workspaces: {value0}',
      thisWorkspaceIsNoLongerInThe3:
        'This workspace is no longer in the current node snapshot and cannot be opened.',
      unableToLoadTheNodeState: 'Unable to load the node state: {value0}'
    },
    workbenchSessionSelectionService: {
      unableToLoadConversationHistory: 'Unable to load conversation history: {value0}'
    },
    workbenchWorkspaceTreeController: {
      thisWorkspaceIsNoLongerInThe:
        'This workspace is no longer in the current node snapshot and cannot be opened.',
      unableToLoadNodeWorkspaces: 'Unable to load node workspaces: {value0}',
      unregisterThisDoesNotDeleteTheLocal:
        'Remove workspace “{value0}”? This does not delete the local directory and will be rejected while tasks are running.',
      unregisterWorkspace: 'Remove workspace',
      unregister: 'Remove workspace',
      cancel: 'Cancel',
      theWorkspaceWasUnregisteredItsLocalDirectory:
        'The workspace was removed. Its local directory was not deleted.',
      unableToUnregisterTheWorkspace: 'Unable to remove the workspace: {value0}'
    },
    workspaceTree: {
      filterNodeWorkspaces: 'Filter Nodes and Workspaces',
      noMatchingResources: 'No matching Nodes or Workspaces.',
      ungrouped: 'Ungrouped',
      expandWorkspaceGroup: 'Expand Workspace group {value0}',
      collapseWorkspaceGroup: 'Collapse Workspace group {value0}',
      moveWorkspaceToGroup: 'Move to Group',
      workspaceGroupName: 'Workspace group',
      workspaceGroupMovePlaceholder: 'Select an existing group or enter a new group',
      emptyWorkspaceGroupLeavesUngrouped:
        'Save with an empty value to remove this Workspace from its group.',
      workspaceGroupNameTooLong: 'Workspace group name cannot exceed 128 characters.',
      enterWorkspaceName: 'Enter a workspace name.',
      renameWorkspace: 'Rename workspace',
      workspaceNameRequired: 'Workspace name is required.',
      workspaceNameTooLong: 'Workspace name cannot exceed 255 characters.',
      save: 'Save',
      cancel: 'Cancel'
    }
  }
} as const;
