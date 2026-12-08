import {
  computerUseDisableInputSchema,
  computerUseEnableInputSchema,
  computerUseEnableResultSchema,
  type ComputerUseCapability,
  type ComputerUseEnableResult
} from '@myagentroam/protocol';
import { saveNodeConfig, type NodeConfig } from '../config.js';
import { ComputerUseRuntimeError } from '../computer-use-runtime.js';
import {
  canUseDesktop,
  ComputerUseError,
  type ComputerSupport
} from '../computer-use/contracts.js';
import type { ComputerUseProvider } from '../computer-use/provider.js';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import { nodeOperationData } from '../connection/node-operation-data.js';
import type { NodeConfigMutations } from './node-config-mutations.js';

interface ComputerUseEnablementServiceOptions {
  readonly mutations: NodeConfigMutations;
  readonly config: () => NodeConfig | undefined;
  readonly setConfig: (config: NodeConfig) => void;
  readonly configPath: string | undefined;
  readonly provider: Pick<ComputerUseProvider, 'support' | 'reset'>;
  readonly verifyRuntime: () => Promise<string>;
  readonly publish: (capability: ComputerUseCapability) => void;
  readonly now?: () => number;
}

/** Persists Computer Use authorization and owns its asynchronous capability probe. */
export class ComputerUseEnablementService {
  readonly #now: () => number;
  #capability: ComputerUseCapability;
  #probeGeneration = 0;
  #runtimeDirectory: string | undefined;

  constructor(private readonly options: ComputerUseEnablementServiceOptions) {
    this.#now = options.now ?? Date.now;
    this.#capability = this.#disabled();
  }

  capability(): ComputerUseCapability {
    return this.#capability;
  }

  runtimeDirectory(): string | undefined {
    return this.#runtimeDirectory;
  }

  operations(): Readonly<Record<string, NodeOperationHandler>> {
    return {
      'computer.use.enable': (data) => this.options.mutations.run(() => this.enable(data)),
      'computer.use.disable': (data) => this.options.mutations.run(() => this.disable(data))
    };
  }

  initialize(): void {
    this.#beginProbe(false);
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
    this.#beginProbe();
    return computerUseEnableResultSchema.parse({ capability: this.#capability });
  }

  private async disable(data: unknown): Promise<ComputerUseEnableResult> {
    const parsed = computerUseDisableInputSchema.safeParse(nodeOperationData(data));
    if (!parsed.success) throw new Error('COMPUTER_USE_DISABLE_INPUT_INVALID');
    const current = this.options.config();
    if (current === undefined) throw new Error('NODE_CONFIG_UNAVAILABLE');
    this.#probeGeneration += 1;
    this.#runtimeDirectory = undefined;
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
        this.initialize();
        throw error;
      }
    } else {
      await this.options.provider.reset();
    }
    this.#set(this.#disabled());
    return computerUseEnableResultSchema.parse({ capability: this.#capability });
  }

  #beginProbe(publishDisabled = true): void {
    const generation = ++this.#probeGeneration;
    this.#runtimeDirectory = undefined;
    const config = this.options.config();
    if (config === undefined || config.computerUse?.enabled !== true) {
      this.#set(this.#disabled(), publishDisabled);
      return;
    }
    if (config.computerUse?.runtimeExecutable !== undefined) {
      // An old custom Python override is not silently reinterpreted as Cua.
      this.#set(this.#unavailable('COMPUTER_RUNTIME_LEGACY_OVERRIDE'));
      return;
    }
    this.#set({
      apiVersion: 2,
      enabled: true,
      state: 'INITIALIZING',
      backend: 'CUA',
      supportsScreenshot: false,
      supportsInput: false,
      supportsPrimaryDisplay: false,
      measuredAt: this.#now()
    });
    void this.options.provider
      .reset()
      .then(async () => {
        if (generation !== this.#probeGeneration) return;
        const directory = await this.options.verifyRuntime();
        if (generation !== this.#probeGeneration) return;
        // Only the current enablement attempt can expose a verified dependency to its provider.
        this.#runtimeDirectory = directory;
        const support = await this.options.provider.support();
        if (generation !== this.#probeGeneration) return;
        this.#set(this.#fromSupport(support));
      })
      .catch((error: unknown) => {
        if (generation !== this.#probeGeneration) return;
        this.#runtimeDirectory = undefined;
        this.#set(
          this.#unavailable(
            error instanceof ComputerUseError || error instanceof ComputerUseRuntimeError
              ? error.code
              : 'COMPUTER_PROBE_FAILED'
          )
        );
      });
  }

  #fromSupport(support: ComputerSupport): ComputerUseCapability {
    if (!canUseDesktop(support))
      return this.#unavailable(support.reasonCode ?? 'COMPUTER_UNAVAILABLE', support);
    return {
      apiVersion: 2,
      enabled: true,
      state: 'AVAILABLE',
      backend: 'CUA',
      supportsScreenshot: support.supportsScreenshot,
      supportsInput: support.supportsInput,
      supportsPrimaryDisplay: support.supportsPrimaryDisplay,
      runtimeVersion: support.runtimeVersion,
      measuredAt: this.#now()
    };
  }

  #disabled(): ComputerUseCapability {
    return {
      apiVersion: 2,
      enabled: false,
      state: 'DISABLED',
      backend: 'CUA',
      supportsScreenshot: false,
      supportsInput: false,
      supportsPrimaryDisplay: false,
      measuredAt: this.#now()
    };
  }

  #unavailable(
    reasonCode: string,
    support?: Pick<
      ComputerSupport,
      'supportsScreenshot' | 'supportsInput' | 'supportsPrimaryDisplay'
    >
  ): ComputerUseCapability {
    return {
      apiVersion: 2,
      enabled: true,
      state: 'UNAVAILABLE',
      backend: 'CUA',
      supportsScreenshot: support?.supportsScreenshot ?? false,
      supportsInput: support?.supportsInput ?? false,
      supportsPrimaryDisplay: support?.supportsPrimaryDisplay ?? false,
      reasonCode,
      measuredAt: this.#now()
    };
  }

  #set(capability: ComputerUseCapability, publish = true): void {
    this.#capability = computerUseEnableResultSchema.parse({ capability }).capability;
    if (publish) this.options.publish(this.#capability);
  }
}
