import type { SessionReferenceTarget } from '@myagentroam/protocol';
export {
  parseSessionReference,
  type SessionReferenceTarget,
  type SessionReference
} from '@myagentroam/protocol';
export type SessionReferencePane = 'aside' | 'main';
export type OpenSessionReference = (
  target: SessionReferenceTarget,
  pane: SessionReferencePane
) => void | Promise<void>;
