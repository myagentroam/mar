import type {
  ComputerUseCapability,
  ConversationHostingCapability,
  RemoteDesktopCapability
} from '@myagentroam/protocol';
import type { NodeUpgradeProgress } from './node-upgrade.js';

export interface ResourceRow<Owner = unknown> {
  key: string;
  resourceType: 'NODE' | 'WORKSPACE';
  nodeId: string;
  nodeLabel?: string;
  workspaceId: string | null;
  label: string;
  ownership: Owner;
  ownerUsername?: string;
  manageable?: boolean;
  /** Registry-only rows carry no operational details or management authority. */
  registrationOnly?: boolean;
  connected?: boolean;
  upgradeProgress?: NodeUpgradeProgress | null;
  disabled?: boolean;
  lastHeartbeatAt?: number | null;
  registeredAddress?: string;
  platform?: string;
  architecture?: string;
  nodeAppVersion?: string;
  nodeVersion?: string;
  /** Registry-authoritative Node preference. */
  idleUpgradeEnabled?: boolean;
  metadata?: {
    upgrade?: {
      state?: 'WAITING_FOR_RUNS' | 'READY_TO_RESTART' | 'FAILED';
      activeRunCount?: number;
      errorCode?: string;
    };
    runtimeCommands?: readonly unknown[];
  };
  upgradeAvailability?: {
    state:
      | 'AVAILABLE'
      | 'CURRENT'
      | 'SERVER_OLDER'
      | 'VERSION_INVALID'
      | 'NODE_UNSUPPORTED'
      | 'PACKAGE_UNAVAILABLE';
    targetVersion: string;
  };
  capabilities?: {
    codex?: { available?: boolean; version?: string };
    claudeCode?: { available?: boolean; version?: string };
    openCode?: { available?: boolean; version?: string };
    conversationHosting?: ConversationHostingCapability;
    computerUse?: ComputerUseCapability;
    remoteDesktop?: RemoteDesktopCapability;
  };
  path?: string;
}
