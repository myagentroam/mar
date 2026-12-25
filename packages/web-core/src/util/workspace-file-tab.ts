export type WorkspaceFileTabKind =
  | 'WORKTREE_TEXT'
  | 'WORKTREE_DIFF'
  | 'HISTORY_DIFF'
  | 'HISTORY_TEXT'
  | 'WORKTREE_PREVIEW'
  | 'TOOL_CHANGE_DIFF';

export interface WorkspaceFileTab {
  readonly id: number;
  readonly quotePane?: 'main' | 'aside';
  readonly identity: string;
  readonly kind: WorkspaceFileTabKind;
  /** For Hosted files workspaceId is the conversation, not a Workspace grant. */
  readonly conversationFileId?: string;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly fileName: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly gitFile?: boolean;
  readonly commit?: string;
  readonly previousPath?: string;
  readonly refs?: readonly string[];
  readonly paths?: readonly string[];
  readonly previewKind?:
    | 'IMAGE'
    | 'PDF'
    | 'DOCUMENT'
    | 'SPREADSHEET'
    | 'PRESENTATION'
    | 'VIDEO'
    | 'AUDIO'
    | 'UNSUPPORTED';
  readonly targetLine?: number;
  readonly targetColumn?: number;
  readonly toolChange?: {
    readonly scope: 'SESSION' | 'CONVERSATION';
    readonly sessionId: string;
    readonly changeId: string;
    readonly diff: Extract<import('@myagentroam/protocol').FileChangeDiff, { status: 'available' }>;
  };
}

export type WorkspaceFileOpenIntent = Omit<WorkspaceFileTab, 'id' | 'identity' | 'fileName'>;

export interface WorkspaceFileTabsSnapshot {
  readonly tabs: readonly WorkspaceFileTab[];
  readonly activeIdentity?: string;
}

export function workspaceFileTabIdentity(intent: WorkspaceFileOpenIntent): string {
  // The Node assigns one projection id to both a persistent file and its logical links.
  const owner = JSON.stringify([intent.nodeId, intent.workspaceId]);
  if (intent.conversationFileId !== undefined)
    return 'chat:' + owner + ':' + intent.conversationFileId;
  const repositoryPath = intent.repositoryPath ?? '';
  const worktreePath = intent.worktreePath ?? '';
  switch (intent.kind) {
    case 'TOOL_CHANGE_DIFF':
      return `${owner}:tool-change\0${intent.toolChange?.scope ?? ''}\0${intent.toolChange?.sessionId ?? ''}\0${intent.toolChange?.changeId ?? ''}\0${intent.toolChange?.diff.resourceRef ?? ''}`;
    case 'WORKTREE_TEXT':
      return `${owner}:worktree-text\0${repositoryPath}\0${worktreePath}\0${intent.path}${intent.gitFile ? '\0git' : ''}`;
    case 'WORKTREE_DIFF':
      return `${owner}:worktree-diff\0${repositoryPath}\0${worktreePath}\0${intent.path}`;
    case 'HISTORY_DIFF':
      return `${owner}:history-diff\0${repositoryPath}\0${intent.commit ?? ''}\0${intent.previousPath ?? ''}\0${intent.path}`;
    case 'HISTORY_TEXT':
      return `${owner}:history-text\0${repositoryPath}\0${intent.commit ?? ''}\0${intent.path}`;
    case 'WORKTREE_PREVIEW':
      return `${owner}:worktree-preview\0${repositoryPath}\0${worktreePath}\0${intent.path}${intent.gitFile ? '\0git' : ''}`;
  }
}

export function workspaceFileTabName(path: string): string {
  return path.split('/').at(-1) ?? path;
}
