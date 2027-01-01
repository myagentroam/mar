import { release, version } from 'node:os';
import nodePackage from '../package.json' with { type: 'json' };
import type { NodeCapabilities } from '@myagentroam/protocol';
import { probeClaudeCode, probeClaudeCodeVersion } from './runner/claude/claude-agent-sdk.js';
import { probeCodex, probeCodexAsync } from './runner/codex/codex-app-server.js';
import { probeOpenCode, probeOpenCodeAsync } from './opencode-runtime.js';
import { detectRuntimeCommands } from './runtime-command-detector.js';
import { detectDesktopSession } from './desktop-session.js';

const nodeAppVersion = typeof nodePackage.version === 'string' ? nodePackage.version : 'unknown';
const runtimeCredentialCapability = (): NonNullable<
  NodeCapabilities['marAgentRuntimeCredentials']
> => ({
  apiVersion: 1,
  websocket: true,
  serviceTiers: ['auto', 'default', 'flex', 'priority', 'fast', 'ultrafast'],
  namespacedTools: true,
  responsesOptionalParameters: true,
  responsesHttpContinuation: true,
  modelSocks5Proxy: true,
  resourceInput: true,
  httpVersions: ['1.1', '2']
});
const workspaceDirectTransferCapability = (): NonNullable<
  NodeCapabilities['workspaceDirectTransfer']
> => ({
  apiVersion: 3,
  transport: true,
  upload: true,
  download: true,
  range: true,
  gitCommitBlob: true,
  maxChunkBytes: 256 * 1024
});
const terminalDirectCapability = (): NonNullable<NodeCapabilities['terminalDirect']> => ({
  apiVersion: 1,
  transport: true
});

export function reportedPlatform(
  platform: NodeJS.Platform = process.platform
): 'windows' | 'linux' | 'macos' {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  return 'linux';
}

function isSupportedPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'linux' || platform === 'darwin';
}

export function unavailableCapabilities(): NodeCapabilities {
  if (!isSupportedPlatform()) {
    throw new Error('NODE_PLATFORM_UNSUPPORTED');
  }
  return {
    platform: reportedPlatform(),
    architecture: process.arch,
    nodeAppVersion,
    nodeVersion: process.version,
    metadata: {
      osRelease: release(),
      osVersion: version()
    },
    codex: { available: false },
    claudeCode: { available: false },
    openCode: { available: false },
    marAgent: { available: true, version: nodeAppVersion },
    marAgentRuntimeCredentials: runtimeCredentialCapability(),
    promptCompletion: { apiVersion: 1, contextVersion: 3, automaticTriggers: true },
    chatgptLogin: { apiVersion: 1, loopback: true },
    workspaceDirectTransfer: workspaceDirectTransferCapability(),
    sessionAside: { apiVersion: 1 },
    sessionCollaboration: true,
    sessionGroups: { apiVersion: 1 },
    terminalDirect: terminalDirectCapability()
  };
}

export function detectCapabilities(
  commands: {
    readonly codex?: string;
    readonly claudeCode?: string;
    readonly openCode?: string;
  } = {}
): NodeCapabilities {
  if (!isSupportedPlatform()) {
    throw new Error('NODE_PLATFORM_UNSUPPORTED');
  }
  const codex = probeCodex(commands.codex);
  const claudeCode = probeClaudeCode(commands.claudeCode);
  const openCode = probeOpenCode(commands.openCode);
  return {
    platform: reportedPlatform(),
    architecture: process.arch,
    nodeAppVersion,
    nodeVersion: process.version,
    metadata: {
      osRelease: release(),
      osVersion: version()
    },
    codex: {
      available: codex.available && codex.compatible,
      ...(codex.version === undefined ? {} : { version: codex.version })
    },
    claudeCode: {
      available: claudeCode.available && claudeCode.compatible,
      ...(claudeCode.version === undefined ? {} : { version: claudeCode.version })
    },
    openCode: {
      available: openCode.available && openCode.compatible,
      ...(openCode.version === undefined ? {} : { version: openCode.version })
    },
    marAgent: { available: true, version: nodeAppVersion },
    marAgentRuntimeCredentials: runtimeCredentialCapability(),
    promptCompletion: { apiVersion: 1, contextVersion: 3, automaticTriggers: true },
    chatgptLogin: { apiVersion: 1, loopback: true },
    workspaceDirectTransfer: workspaceDirectTransferCapability(),
    sessionAside: { apiVersion: 1 },
    sessionCollaboration: true,
    sessionGroups: { apiVersion: 1 },
    terminalDirect: terminalDirectCapability()
  };
}

export async function detectCapabilitiesAsync(
  commands: {
    readonly codex?: string;
    readonly claudeCode?: string;
    readonly openCode?: string;
  } = {},
  signal?: AbortSignal
): Promise<NodeCapabilities> {
  if (!isSupportedPlatform()) {
    throw new Error('NODE_PLATFORM_UNSUPPORTED');
  }
  signal?.throwIfAborted();
  // Windows CLI shims can spawn their own process trees. Keep one lane for
  // runners and desktop discovery, and one for the runtime commands.
  async function probeEnvironment() {
    const codex = () => probeCodexAsync(commands.codex);
    const claude = () => probeClaudeCodeVersion(commands.claudeCode);
    const openCode = () => probeOpenCodeAsync(commands.openCode);
    if (process.platform === 'win32') {
      const codexResult = await codex();
      signal?.throwIfAborted();
      const claudeResult = await claude();
      signal?.throwIfAborted();
      const openCodeResult = await openCode();
      signal?.throwIfAborted();
      return [codexResult, claudeResult, openCodeResult, await detectDesktopSession()] as const;
    }
    return Promise.all([codex(), claude(), openCode(), detectDesktopSession()]);
  }
  const [[codex, claudeCode, openCode, desktopSession], runtimeCommands] = await Promise.all([
    probeEnvironment(),
    detectRuntimeCommands(signal)
  ]);
  signal?.throwIfAborted();
  return {
    platform: reportedPlatform(),
    architecture: process.arch,
    nodeAppVersion,
    nodeVersion: process.version,
    metadata: {
      osRelease: release(),
      osVersion: version(),
      runtimeCommands,
      desktopSession
    },
    codex: {
      available: codex.available && codex.compatible,
      ...(codex.version === undefined ? {} : { version: codex.version })
    },
    claudeCode: {
      available: claudeCode.available && claudeCode.compatible,
      ...(claudeCode.version === undefined ? {} : { version: claudeCode.version })
    },
    openCode: {
      available: openCode.available && openCode.compatible,
      ...(openCode.version === undefined ? {} : { version: openCode.version })
    },
    marAgent: { available: true, version: nodeAppVersion },
    marAgentRuntimeCredentials: runtimeCredentialCapability(),
    promptCompletion: { apiVersion: 1, contextVersion: 3, automaticTriggers: true },
    chatgptLogin: { apiVersion: 1, loopback: true },
    workspaceDirectTransfer: workspaceDirectTransferCapability(),
    sessionAside: { apiVersion: 1 },
    sessionCollaboration: true,
    sessionGroups: { apiVersion: 1 },
    terminalDirect: terminalDirectCapability()
  };
}
