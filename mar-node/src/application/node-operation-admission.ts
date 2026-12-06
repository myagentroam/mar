import { nodeLog } from '../operational.js';
import { isPlainRecord } from '../util/records.js';
import type { GitOperationService } from '../service/git-operation-service.js';
import type { PlannedRestartHandoff } from '../service/planned-restart-handoff.js';
import type { NodeUpgradeCoordinator } from '../service/node-upgrade-coordinator.js';

/** Owns operation admission and the in-flight work joined during shutdown. */
export class NodeOperationAdmission {
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly upgradeGuardedInFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly stopped: () => boolean,
    private readonly databaseAvailable: () => boolean,
    private readonly nodeId: () => string | undefined,
    private readonly restart: PlannedRestartHandoff,
    private readonly upgrade: NodeUpgradeCoordinator,
    private readonly git: GitOperationService,
    private readonly router: { execute(operation: string, data: unknown): Promise<unknown> }
  ) {}

  async execute(operation: string, data: unknown): Promise<unknown> {
    if (this.stopped()) throw new Error('NODE_STOPPED');
    const input = isPlainRecord(data) ? data : {};
    if (this.restart.blocksOperation(operation, input)) throw new Error('SESSION_RESTART_PENDING');
    if (!this.databaseAvailable()) throw new Error('NODE_DATABASE_UNAVAILABLE');
    const upgradeGuarded = this.upgrade.guardsWork(operation);
    if (upgradeGuarded && this.upgrade.pending()) throw new Error('NODE_UPGRADE_PENDING');
    nodeLog('node.operation', { nodeId: this.nodeId(), operation });
    const task = this.git.execute(operation, data, (value) => {
      // Git preparation awaits workspace/credential leases after admission; re-check the
      // gate here so an upgrade accepted in that window cannot run on the old Node.
      if (upgradeGuarded && this.upgrade.pending()) throw new Error('NODE_UPGRADE_PENDING');
      return this.router.execute(operation, value);
    });
    this.inFlight.add(task);
    // Accepted work stays busy from admission to completion, including Git preparation
    // before the domain owner registers it. Read-only requests are not counted.
    if (upgradeGuarded) this.upgradeGuardedInFlight.add(task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(task);
      this.upgradeGuardedInFlight.delete(task);
    }
  }

  hasInFlightUpgradeGuardedWork(): boolean {
    return this.upgradeGuardedInFlight.size > 0;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }
}
