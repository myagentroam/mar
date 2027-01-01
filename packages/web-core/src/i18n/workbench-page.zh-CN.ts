export const workbenchPageZhCN = {
  workbench: {
    recoverUpload: '选择中断上传的原文件',
    closeSidebar: '关闭侧滑菜单',
    closeWorkspaceTools: '关闭工作区工具'
  },
  common: {
    filterLabel: '{label}：',
    loading: '加载中…',
    retry: '重试',
    nodeOfflineRetry: '节点离线，点击重试',
    listLoadFailed: '加载失败',
    refreshFailed: '刷新失败',
    listStale: '列表可能未更新，请刷新核实。',
    created: '已创建',
    saved: '已保存',
    deleted: '已删除',
    keyRevoked: '已撤销 API Key',
    sessionRevoked: '已注销该会话',
    revoked: '已撤销授权',
    loadFailedRetry: '加载失败，点击重试',
    webReady: 'Web Console 已就绪'
  },
  navigation: {
    back: '返回',
    returnContext: '返回来源',
    connectors: '连接器',
    personalKey: '个人 API Key',
    groups: {
      marAgent: 'MAR Agent',
      resources: '工作资源',
      capabilities: '能力与应用',
      environment: '运行环境',
      organization: '组织与权限',
      system: '系统',
      workbench: '工作台',
      agent: 'Agent 偏好',
      tools: '工作环境',
      identity: '账户',
      other: '其他'
    },
    order: {
      discard: '放弃尚未保存的模型顺序？',
      upLabel: '向上',
      downLabel: '向下',
      up: '向上移动 {name}',
      down: '向下移动 {name}',
      moved: '{name} 已移至第 {position} 位',
      readonly: '当前为只读模式，无法调整顺序。',
      empty: '暂无可用的对话模型',
      verify: '请刷新核对已保存的顺序。'
    },
    nodeManagement: '节点',
    workspaceManagement: '工作区',
    skillConfiguration: '技能与 MCP',
    skillSources: '技能源',
    mcpSources: 'MCP 源',
    secrets: '环境密钥',
    marAgentModels: '模型',
    configuration: '系统配置',
    system: '系统信息',
    nodes: '工作',
    account: '账户安全',
    personalInstructions: '个性化提示词',
    shortcuts: '快捷键',
    about: '关于'
  },
  webUpdate: {
    title: '有可用应用更新',
    message: '新版本 v{value0} 可用，点击更新并刷新所有应用窗口。',
    unavailable: '更新尚不能应用，请检查更新后重试。',
    displayModeLabel: '运行方式',
    desktopUpdates: '版本更新',
    desktopUpdateHint: '工作台更新仅更新 Web 界面。升级 MAR Desktop 需另行下载并运行新版安装包。',
    displayMode: { desktop: 'MAR Desktop', browser: '浏览器标签页', standalone: 'PWA 独立窗口' },
    offlineLabel: '应用资源缓存',
    offline: {
      preparing: '正在准备应用界面资源。',
      ready: '应用外壳已缓存，功能使用仍需联网。',
      degraded: '应用外壳缓存不可用，请联网检查更新。',
      online: '当前仅在线加载应用资源。'
    },
    check: '检查更新',
    apply: '应用更新',
    reloadPrepared: '重新加载已准备版本',
    usePrepared: '使用已准备版本',
    reloadAvailable: '可在当前窗口重新加载已准备版本。',
    upToDate: '没有可用更新。',
    available: '有可用更新。',
    checkFailed: '无法检查更新，请联网后重试。'
  },
  generated: {
    workbenchSurface: {
      restoringWorkspace: '正在恢复工作台',
      nodeListUnavailable: '暂时无法加载节点列表，已打开的工作区标签仍会保留。',
      workspaceMetadataUnavailable: '工作区信息暂不可用',
      retryWorkspace: '重试加载',
      connectionOffline: '连接已中断',
      selectAWorkspace: '选择一个工作区',
      selectANodeInTheResourceExplorer: '从左侧资源管理器直接打开一个已登记的工作区。',
      noNodeConnectedYetCreateARegistration:
        '还没有绑定节点？前往节点管理创建注册密钥，并在目标机器启动节点后回到这里选择。',
      openNodeManagement: '前往节点管理',
      openAWorkspace: '打开一个工作区',
      selectAWorkspaceOnTheCurrentNode: '从左侧资源管理器打开工作区，或切换已打开的标签。',
      agentConversation: 'Agent 对话',
      run: '执行 /{value0}',
      typeForCommandsToReferenceWorkspaceFiles:
        "输入 / 调用命令、# 使用快捷提示词、{'@'} 提及文件或会话、$ 引用密钥，向 {value0} 提问...",
      readOnlyInspector: '只读检查器',
      workspace: '工作区'
    },
    workbenchSelectionStateService: { unknown: '未知' },
    workbenchPageController: {
      noNodeSelected: '未选择节点',
      theNodeIsDisabledOnlyTheCurrent: '节点已禁用；当前内容仅供查看，无法继续同步。',
      theNodeIsOfflineLoadedContentIs: '节点离线，已读取的内容只读且不会发起控制操作。',
      nodeWorkbenchCapabilitiesAreUnavailable: '节点 Workbench 能力不可用：{value0}。',
      unableToOpenTheSessionLinkedTo: '无法打开通知关联会话：{value0}',
      aNewerInstanceWithTheSameIdentity:
        '当前节点已被同一身份的新实例接管，终端和未持久化运行状态可能已重置。',
      receivedAnUnreadableLiveUpdate: '收到无法读取的实时更新。',
      unknown: '未知',
      createANewSessionBranchBeforeThis:
        '将从此用户消息之前创建新会话分支。原会话和工作区文件不会改变。',
      branchThroughMessage:
        '新会话将保留至这条回复，不包含之后的内容。原任务继续运行，工作区文件不会回滚。',
      createANewSessionBranchThatRetains:
        '将保留此 Agent 消息所在的完整对话轮次并创建新会话分支。原会话和工作区文件不会改变。',
      createSessionBranch: '创建会话分支',
      createBranch: '创建分支',
      cancel: '取消',
      branchDraftPreserved: '已创建分支，已保留侧栏草稿。需要原文时，请从原会话复制。',
      sessionBranchCreated: '已创建会话分支。',
      sessionBranchCreatedButLoadFailed: '会话分支已创建，但无法打开：{value0}',
      rollbackCompletedButLoadFailed: '对话已回滚，但无法重新加载：{value0}',
      unableToCreateSessionBranch: '无法创建会话分支：{value0}',
      rollbackConversationWarning:
        '此操作会在当前会话中永久删除这条用户消息及其后的全部对话记录。工作区文件不会回滚。仅当输入框为空时，才会回填这条消息的文字。',
      rollbackConversation: '回滚对话',
      confirmRollbackConversation: '回滚',
      unableToRollbackConversation: '无法回滚对话：{value0}'
    }
  }
} as const;
