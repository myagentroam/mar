export const LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION = 1;

export type LinuxSandboxNetworkMode = 'NONE' | 'UNRESTRICTED';

export interface LinuxSandboxMount {
  readonly source: string;
  readonly destination: string;
  readonly access: 'READ_ONLY' | 'READ_WRITE';
}

export type LinuxSandboxTemporaryDirectory =
  { readonly kind: 'EPHEMERAL' } | { readonly kind: 'MOUNT'; readonly source: string };

export type LinuxSandboxWorkingDirectory =
  { readonly kind: 'REQUEST' } | { readonly kind: 'SANDBOX'; readonly path: string };

/** Host-controlled, read-only search roots. Process requests cannot add paths. */
export interface LinuxSandboxRuntime {
  readonly name: string;
  readonly directories: readonly { readonly source: string; readonly path: string }[];
  readonly searchPaths: Partial<
    Record<'PATH' | 'PYTHONPATH' | 'NODE_PATH' | 'XDG_DATA_DIRS', readonly string[]>
  >;
}

export interface BubblewrapSandboxProfile {
  /** Fixed executable files selected by the Host, never by a process request. */
  readonly commands?: readonly { readonly name: string; readonly source: string }[];
  readonly runtime?: LinuxSandboxRuntime;
  readonly policyVersion: number;
  /** Aggregate cgroup v2 memory limit for this sandbox, including descendants. */
  readonly maxMemoryBytes?: number;
  /** Default REQUIRED. BEST_EFFORT permits Bubblewrap without a scope on unsupported hosts. */
  readonly memoryLimitMode?: 'REQUIRED' | 'BEST_EFFORT';
  readonly networkMode?: LinuxSandboxNetworkMode;
  readonly mounts?: readonly LinuxSandboxMount[];
  /** An isolated, Host-owned directory for /home/mar. The reserved .mar subtree stays ephemeral. */
  readonly persistentHomeDirectory?: string;
  readonly temporaryDirectory?: LinuxSandboxTemporaryDirectory;
  readonly workingDirectory?: LinuxSandboxWorkingDirectory;
}

export interface BubblewrapSandboxExecutorOptions {
  readonly profile: BubblewrapSandboxProfile;
  readonly bubblewrapPath?: string;
}
