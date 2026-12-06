export interface NodeUpgradeAttemptRecord {
  readonly attemptId: string;
  readonly origin: 'MANUAL' | 'AUTO';
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly state: 'WAITING_FOR_RUNS' | 'UPGRADING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly failure?: {
    readonly code: string;
    readonly message: string;
    readonly details?: string;
    readonly step: 'CLOSING_NODE' | 'INSTALLING' | 'WAITING_FOR_ONLINE';
    readonly kind: 'INSTALL' | 'START';
  };
}

export interface NodeUpgradeHistoryPage {
  readonly attempts: readonly NodeUpgradeAttemptRecord[];
  readonly total: number;
}

/**
 * Web adapter for the two administrative facts: the Node preference write and the
 * read-only attempt history. Server owns authorization and persistence; this service
 * never infers effectiveness or reconstructs progress locally.
 */
export class NodeIdleUpgradeService {
  constructor(private readonly request: <T>(path: string, init?: RequestInit) => Promise<T>) {}

  setEnabled(nodeId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    return this.request(`/api/nodes/${encodeURIComponent(nodeId)}/idle-upgrade`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
  }

  history(
    nodeId: string,
    input: { readonly offset: number; readonly limit: number },
    signal: AbortSignal
  ): Promise<NodeUpgradeHistoryPage> {
    const query = new URLSearchParams({
      offset: String(input.offset),
      limit: String(input.limit)
    });
    return this.request(
      `/api/nodes/${encodeURIComponent(nodeId)}/upgrade-history?${query.toString()}`,
      { signal }
    );
  }
}

/** Bounded diagnostic from a persisted attempt; never includes credentials or transport internals. */
export function upgradeFailureDiagnostic(
  failure: NodeUpgradeAttemptRecord['failure']
): string | undefined {
  if (failure === undefined) return undefined;
  const detail = [failure.message, failure.details].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
  return detail.length === 0 ? failure.code : `${failure.code}: ${detail.join(' — ')}`;
}
