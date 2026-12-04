export type { FileNavigationRequest } from '@myagentroam/code-editor/navigation';

export type WorkspaceNavigationNotice = 'LIMITED' | 'UNAVAILABLE' | 'INCOMPLETE';

export interface WorkspaceNavigationTarget {
  readonly source: 'DEFINITION' | 'REFERENCE' | 'FILE';
  readonly path: string;
  readonly line: number;
  readonly column?: number | undefined;
  readonly kind?: string | undefined;
  readonly scope?: string | undefined;
  readonly preview?: string | undefined;
}
