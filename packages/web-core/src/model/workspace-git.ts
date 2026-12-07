import type { PublicError, WorkspaceChange, WorkspaceGitTracking } from '@myagentroam/protocol';

export interface HistoryRef {
  readonly name: string;
  readonly displayName: string;
  readonly kind: 'LOCAL' | 'REMOTE';
  readonly hash: string;
  readonly current: boolean;
}

export interface HistoryCommit {
  readonly hash: string;
  readonly parents: readonly string[];
  readonly subject: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committedAt: number;
  readonly refs: readonly string[];
}

export interface HistoryFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly change: string;
}

export interface ChangeEntry {
  readonly directory?: false;
  readonly repositoryPath: string;
  readonly repositoryName: string;
  readonly source: 'ROOT' | 'SUBMODULE' | 'WORKTREE';
  readonly worktreePath?: string;
  readonly path: string;
  readonly state: 'STAGED' | 'UNSTAGED' | 'UNTRACKED';
  readonly change: string;
  readonly diffAvailable: boolean;
  readonly deleteUntrackedUnavailable?: true;
  readonly restoreUnavailable?: WorkspaceChange['restoreUnavailable'];
}

export type ChangeListEntry = ChangeEntry | { readonly directory: true; readonly path: string };

export interface ChangeRepository {
  readonly repositoryPath: string;
  readonly repositoryName: string;
  readonly source: 'ROOT' | 'SUBMODULE' | 'WORKTREE';
  readonly worktreePath?: string;
  readonly physicalPath?: string;
  readonly current: boolean;
  readonly branch: string | null;
  readonly tracking?: WorkspaceGitTracking;
  readonly head?: string;
  readonly status?: 'CLEAN' | 'DIRTY' | 'UNAVAILABLE';
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly error?: PublicError;
  readonly changesTruncated?: boolean;
  readonly changes: readonly ChangeListEntry[];
}

export interface GitWorktreeSummary {
  readonly directoryName: string;
  readonly branch: string | null;
  readonly head: string;
  readonly current: boolean;
  readonly status: 'CLEAN' | 'DIRTY' | 'UNAVAILABLE';
  readonly locked: boolean;
  readonly prunable: boolean;
}
