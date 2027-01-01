export const workbenchPageEnUS = {
  workbench: {
    recoverUpload: 'Select the original file for the interrupted upload',
    closeSidebar: 'Close sidebar',
    closeWorkspaceTools: 'Close workspace tools'
  },
  common: {
    filterLabel: '{label}:',
    loading: 'Loading…',
    retry: 'Retry',
    nodeOfflineRetry: 'Node offline. Retry',
    listLoadFailed: 'Failed to load',
    refreshFailed: 'Refresh failed',
    listStale: 'The list may be out of date. Refresh to verify.',
    created: 'Created',
    saved: 'Saved',
    deleted: 'Deleted',
    keyRevoked: 'API key revoked',
    sessionRevoked: 'Session signed out',
    revoked: 'Access revoked',
    loadFailedRetry: 'Failed to load. Retry',
    webReady: 'Web Console ready'
  },
  navigation: {
    back: 'Back',
    returnContext: 'Back to source',
    connectors: 'Connectors',
    personalKey: 'Personal API keys',
    groups: {
      marAgent: 'MAR Agent',
      resources: 'Resources',
      capabilities: 'Capabilities and apps',
      environment: 'Runtime',
      organization: 'Organization and access',
      system: 'System',
      workbench: 'Workbench',
      agent: 'Agent preferences',
      tools: 'Tools',
      identity: 'Account',
      other: 'Other'
    },
    order: {
      discard: 'Discard unsaved changes to your model order?',
      upLabel: 'Up',
      downLabel: 'Down',
      up: 'Move up: {name}',
      down: 'Move down: {name}',
      moved: 'Moved {name} to position {position}',
      readonly: 'Model order is read-only.',
      empty: 'No conversation models available',
      verify: 'Refresh to verify the saved order.'
    },
    nodeManagement: 'Nodes',
    workspaceManagement: 'Workspaces',
    skillConfiguration: 'Skills and MCP',
    skillSources: 'Skill sources',
    mcpSources: 'MCP sources',
    secrets: 'Environment secrets',
    marAgentModels: 'Models',
    configuration: 'System Configuration',
    system: 'System Information',
    nodes: 'Work',
    account: 'Account Security',
    personalInstructions: 'Personal Instructions',
    shortcuts: 'Keyboard Shortcuts',
    about: 'About'
  },
  webUpdate: {
    title: 'Application update available',
    message: 'Version v{value0} is available. Click to update and reload all application windows.',
    unavailable: 'The update is not ready to apply. Check for updates and try again.',
    displayModeLabel: 'Display mode',
    desktopUpdates: 'Updates',
    desktopUpdateHint:
      'Workbench updates only change the Web interface. To update MAR Desktop, download and run the new installer separately.',
    displayMode: {
      desktop: 'MAR Desktop',
      browser: 'Browser tab',
      standalone: 'Standalone PWA window'
    },
    offlineLabel: 'Application resource cache',
    offline: {
      preparing: 'Preparing application interface resources.',
      ready: 'The app shell is cached. Features still require a connection.',
      degraded: 'The app shell cache is unavailable. Connect and check for an update.',
      online: 'Application resources are loaded online only.'
    },
    check: 'Check for updates',
    apply: 'Apply update',
    reloadPrepared: 'Reload prepared version',
    usePrepared: 'Use prepared version',
    reloadAvailable: 'A prepared version can be reloaded in this window.',
    upToDate: 'No update is available.',
    available: 'An update is available.',
    checkFailed: 'Unable to check for updates. Try again when connected.'
  },
  generated: {
    workbenchSurface: {
      restoringWorkspace: 'Restoring workbench',
      nodeListUnavailable: 'The Node list could not be loaded. Your open Workspace tabs are saved.',
      workspaceMetadataUnavailable: 'Workspace information is currently unavailable',
      retryWorkspace: 'Retry loading',
      connectionOffline: 'Connection interrupted',
      selectAWorkspace: 'Select a Workspace',
      selectANodeInTheResourceExplorer:
        'Open a registered workspace directly from the resource explorer.',
      noNodeConnectedYetCreateARegistration:
        'No node connected yet? Create a registration key in Node management, start the node on the target machine, then return here.',
      openNodeManagement: 'Open Node management',
      openAWorkspace: 'Open a Workspace',
      selectAWorkspaceOnTheCurrentNode:
        'Open a workspace from the resource explorer or switch to an open tab.',
      agentConversation: 'Agent conversation',
      run: 'Run /{value0}',
      typeForCommandsToReferenceWorkspaceFiles:
        "Type / for commands, # for quick prompts, {'@'} to mention files or Sessions, or $ to reference secrets and ask {value0}...",
      readOnlyInspector: 'Read-only inspector',
      workspace: 'Workspace'
    },
    workbenchSelectionStateService: { unknown: 'Unknown' },
    workbenchPageController: {
      noNodeSelected: 'No node selected',
      theNodeIsDisabledOnlyTheCurrent:
        'The node is disabled. Only the current workspace snapshot is available.',
      theNodeIsOfflineLoadedContentIs:
        'The node is offline. Loaded content is read-only and no control operations will be sent.',
      nodeWorkbenchCapabilitiesAreUnavailable:
        'Node Workbench capabilities are unavailable: {value0}.',
      unableToOpenTheSessionLinkedTo:
        'Unable to open the session linked to this notification: {value0}',
      aNewerInstanceWithTheSameIdentity:
        'A newer instance with the same identity has taken over this node. Terminals and unpersisted run state may have been reset.',
      receivedAnUnreadableLiveUpdate: 'Received an unreadable live update.',
      unknown: 'Unknown',
      createANewSessionBranchBeforeThis:
        'Create a new session branch before this user message. The original session and workspace files will not change.',
      branchThroughMessage:
        'The new session will include this reply but nothing after it. The original task continues. Workspace files will not be rolled back.',
      createANewSessionBranchThatRetains:
        'Create a new session branch that retains the complete turn containing this agent message. The original session and workspace files will not change.',
      createSessionBranch: 'Create session branch',
      createBranch: 'Create branch',
      cancel: 'Cancel',
      branchDraftPreserved:
        'Branch created. Your side pane draft was kept. You can copy the message from the original session.',
      sessionBranchCreated: 'Session branch created.',
      sessionBranchCreatedButLoadFailed:
        'The session branch was created, but could not be opened: {value0}',
      rollbackCompletedButLoadFailed:
        'The conversation was rolled back, but could not be reloaded: {value0}',
      unableToCreateSessionBranch: 'Unable to create a session branch: {value0}',
      rollbackConversationWarning:
        'This permanently deletes this user message and all later conversation history in the current session. Workspace files are not rolled back. The message text is restored only if the composer is empty.',
      rollbackConversation: 'Rollback Conversation',
      confirmRollbackConversation: 'Rollback',
      unableToRollbackConversation: 'Unable to roll back the conversation: {value0}'
    }
  }
} as const;
