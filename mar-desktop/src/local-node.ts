export interface OwnerOption {
  value: number;
  label: string;
  children: OwnerOption[];
}
export interface InstallOwners {
  userId: number;
  username: string;
  organizations: OwnerOption[];
  unavailable?: boolean;
}
export interface Selection {
  /** Registration intent only; the server owns subsequent changes. Absent for personal nodes. */
  ownerOrganizationId?: number;
  name: string;
  server: string;
  roots: string[];
  auto: boolean;
  admin: boolean;
}
export type Stage =
  | 'queued'
  | 'check'
  | 'runtime'
  | 'verify'
  | 'package'
  | 'permission'
  | 'launchPermission'
  | 'register'
  | 'connect'
  | 'ready'
  | 'failed'
  | 'paused';
export interface Instance extends Selection {
  /** Unversioned manifests keep their original program and data locations. */
  layout?: 'programData';
  id: string;
  userId: number;
  username: string;
  version: string;
  stage: Stage;
  running: boolean;
  nodeId?: string;
  /** Derived from the latest successful task status; not persisted in the manifest. */
  manageable?: boolean;
  /** Last successful server online confirmation, not current online state. */
  connectionConfirmedAt?: string;
  /** Registration or launch has begun, but online confirmation is still pending. */
  connectionPending?: boolean;
  canCancel?: boolean;
  issue?: Stage | 'account' | 'unknown' | 'missing' | 'incompatible' | 'repairUnavailable';
  bytes?: number;
  total?: number;
  speed?: number;
  history: string[];
}
export function canRetry(row: Instance) {
  if (row.stage === 'ready' || row.issue === 'missing') return false;
  if (row.manageable && row.issue === 'incompatible') return false;
  return row.issue !== 'repairUnavailable' || !!(row.manageable && row.connectionPending);
}
export type Action =
  'start' | 'stop' | 'restart' | 'retry' | 'remove' | 'cancel' | 'logs' | 'data' | 'repair';
export type Settings = Partial<Pick<Selection, 'roots' | 'auto'>>;
export interface NodeConfirmation {
  title: string;
  detail: string;
  button: string;
  danger: boolean;
}
export type Command =
  | { kind: 'settings'; id: string; settings: Settings }
  | { kind: 'owners' }
  | { kind: 'install'; selection: Selection; userId: number }
  | { kind: 'action'; id: string; action: Action; erase?: boolean; remote?: boolean }
  | { kind: 'pick' | 'refresh' | 'background' | 'copy'; id?: string };
export interface NodeView {
  items: Instance[];
  server: string;
  machine: string;
  available: boolean;
  owners?: InstallOwners;
  created?: string;
  saved?: boolean;
  cancelled?: boolean;
  directory?: string;
  error?: boolean;
  readOnly?: boolean;
}
