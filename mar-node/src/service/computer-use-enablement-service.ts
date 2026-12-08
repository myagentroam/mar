import {
  computerUseDisableInputSchema,
  computerUseEnableInputSchema,
  computerUseEnableResultSchema,
  type ComputerUseCapability,
  type ComputerUseEnableResult
} from '@myagentroam/protocol';
import { saveNodeConfig, type NodeConfig } from '../config.js';
import type { ComputerUseProvider } from '../computer-use/provider.js';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import { nodeOperationData } from '../connection/node-operation-data.js';
import type { NodeConfigMutations } from './node-config-mutations.js';

interface ComputerUseEnablementServiceOptions {
  readonly mutations: NodeConfigMutations;
  readonly config: () => NodeConfig | undefined;
  readonly setConfig: (config: NodeConfig) => void;
  readonly configPath: string | undefined;
  readonly provider: Pick<ComputerUseProvider, 'reset'>;
  readonly publish: (capability: ComputerUseCapability) => void;
}

/** Owns the persisted feature switch; runtime failures belong to desktop tasks, not settings. */
export class ComputerUseEnablementService {
  // Report committed config even while disable temporarily closes admission for cleanup.
  #enabled: boolean;

  constructor(private readonly options: ComputerUseEnablementServiceOptions) {
    this.#enabled = options.config()?.computerUse?.enabled === true;
  }

  capability(): ComputerUseCapability {
    return { apiVersion: 3, enabled: this.#enabled };
  }

  operations(): Readonly<Record<string, NodeOperationHandler>> {
    return {
      'computer.use.enable': (data) => this.options.mutations.run(() => this.enable(data)),
      'computer.use.disable': (data) => this.options.mutations.run(() => this.disable(data))
    };
  }

  private async enable(data: unknown): Promise<ComputerUseEnableResult> {
    const parsed = computerUseEnableInputSchema.safeParse(nodeOperationData(data));
    if (!parsed.success) throw new Error('COMPUTER_USE_ENABLE_INPUT_INVALID');
    const current = this.options.config();
    if (current === undefined) throw new Error('NODE_CONFIG_UNAVAILABLE');
    if (current.computerUse?.enabled !== true) {
      const next: NodeConfig = {
        ...current,
        computerUse: {
          ...current.computerUse,
          enabled: true
        }
      };
      await saveNodeConfig(next, this.options.configPath);
      this.options.setConfig(next);
    }
    return this.#commit(true);
  }

  private async disable(data: unknown): Promise<ComputerUseEnableResult> {
    const parsed = computerUseDisableInputSchema.safeParse(nodeOperationData(data));
    if (!parsed.success) throw new Error('COMPUTER_USE_DISABLE_INPUT_INVALID');
    const current = this.options.config();
    if (current === undefined) throw new Error('NODE_CONFIG_UNAVAILABLE');
    if (current.computerUse?.enabled === true) {
      const next: NodeConfig = {
        ...current,
        computerUse: {
          ...current.computerUse,
          enabled: false
        }
      };
      this.options.setConfig(next);
      try {
        await this.options.provider.reset();
        await saveNodeConfig(next, this.options.configPath);
      } catch (error) {
        this.options.setConfig(current);
        throw error;
      }
    }
    return this.#commit(false);
  }

  #commit(enabled: boolean): ComputerUseEnableResult {
    this.#enabled = enabled;
    const result = computerUseEnableResultSchema.parse({ capability: this.capability() });
    this.options.publish(result.capability);
    return result;
  }
}
