import { DEFAULT_CONVERSATION_MEMORY_BYTES } from '@myagentroam/protocol';
import { bundledCommands } from '../bundled-commands.js';
import {
  LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
  type BubblewrapSandboxProfile,
  type LinuxSandboxMount
} from '@myagentroam/agent/sandbox/linux';
import { AgentError } from '@myagentroam/agent';
import { posix } from 'node:path';
import type { ConversationProcessExecutorInput } from './conversation-templates.js';

/** Compiles Node-owned conversation directories into the generic Agent sandbox profile. */
export function conversationSandboxProfile(
  input: ConversationProcessExecutorInput
): BubblewrapSandboxProfile {
  if (
    (input.generatedImagesDirectory === undefined) !==
    (input.generatedImagesLogicalPath === undefined)
  )
    throw new AgentError('SANDBOX_POLICY_INVALID', 'Sandbox policy is invalid.');

  const mounts: LinuxSandboxMount[] = [
    {
      source: input.workspaceDirectory,
      destination: '/workspace',
      access: 'READ_ONLY'
    },
    {
      source: input.filesDirectory,
      destination: '/workspace/files',
      access: 'READ_WRITE'
    },
    {
      source: input.scratchDirectory,
      destination: '/workspace/scratch',
      access: 'READ_WRITE'
    }
  ];

  if (
    input.generatedImagesDirectory !== undefined &&
    input.generatedImagesLogicalPath !== undefined
  )
    mounts.splice(1, 0, {
      source: input.generatedImagesDirectory,
      destination: input.generatedImagesLogicalPath,
      access: 'READ_ONLY'
    });

  const mountedCommands = input.mountedCommands ?? [];
  for (const { mount } of mountedCommands) mounts.push(mount);
  for (const mount of input.bundled?.mounts ?? []) mounts.push({ ...mount, access: 'READ_ONLY' });
  for (const mount of [
    ...(input.connectorMounts ?? []),
    ...(input.helpMount ? [input.helpMount] : [])
  ])
    mounts.push({
      source: mount.physicalPath,
      destination: mount.logicalPath,
      access: 'READ_ONLY'
    });

  if (input.sourceWorkspacePath !== undefined)
    mounts.splice(
      1,
      0,
      {
        source: input.workspaceDirectory,
        destination: input.sourceWorkspacePath,
        access: 'READ_ONLY'
      },
      {
        source: input.filesDirectory,
        destination: posix.join(input.sourceWorkspacePath, 'files'),
        access: 'READ_WRITE'
      },
      {
        source: input.scratchDirectory,
        destination: posix.join(input.sourceWorkspacePath, 'scratch'),
        access: 'READ_WRITE'
      }
    );

  return {
    commands: [
      ...(input.bundled?.commands ?? bundledCommands()).map(({ name, source }) => ({
        name,
        source
      })),
      ...mountedCommands.map(({ command }) => command)
    ],
    policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
    networkMode: input.networkMode,
    memoryLimitMode: 'BEST_EFFORT',
    maxMemoryBytes: input.maxMemoryBytes ?? DEFAULT_CONVERSATION_MEMORY_BYTES,
    ...(input.connectorMounts?.length && input.packageRuntime
      ? { runtime: input.packageRuntime }
      : {}),
    mounts,
    // Only the conversation's data subtree may back HOME, never the SDK session store.
    persistentHomeDirectory: input.sandboxHomeDirectory,
    temporaryDirectory: {
      kind: 'MOUNT',
      source: input.temporaryDirectory
    },
    workingDirectory: { kind: 'REQUEST' }
  };
}
