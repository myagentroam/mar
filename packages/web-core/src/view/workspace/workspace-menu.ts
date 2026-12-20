import type { InjectionKey } from 'vue';
import type { NodeSummary, Workspace } from '../../model/workbench.js';

// The shell owns the commands and dialogs across both the resource tree and slotted surface.
interface WorkspaceMenu {
  readonly current: { node: NodeSummary; workspace: Workspace; loading: boolean } | undefined;
  details(nodeId: string, workspace: Workspace): void;
  rename(nodeId: string, workspace: Workspace): void;
  moveGroup(nodeId: string, workspace: Workspace): void;
}
export const workspaceMenuKey: InjectionKey<WorkspaceMenu> = Symbol('workspaceMenu');
