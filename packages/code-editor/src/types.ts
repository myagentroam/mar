import type { FileReference } from '@myagentroam/code-navigation';

export interface EditorSymbol {
  readonly name: string;
  readonly kind: string;
  readonly from: number;
  readonly depth: number;
}

export interface FileNavigationRequest {
  readonly reference: FileReference;
  readonly sourceContext: {
    readonly text: string;
    readonly position: number;
  };
}
