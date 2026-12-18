import { existsSync } from 'node:fs';
import { LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION } from '@myagentroam/agent/sandbox/linux';
import { describe, expect, it } from 'vitest';
import { probeBubblewrap } from '../../src/service/conversation-hosting-capability-service.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';

describe('hosted conversation sandbox profile', () => {
  it('withholds the shared runtime without admitted connector mounts', () => {
    const packageRuntime = {
      name: 'packages',
      directories: [{ path: 'bin', source: '/opt/mar/packages/bin' }],
      searchPaths: { PATH: ['bin'] }
    };
    const input = {
      workspaceDirectory: '/var/template',
      filesDirectory: '/var/files',
      workDirectory: '/var/work',
      temporaryDirectory: '/var/temp',
      networkMode: 'NONE' as const,
      packageRuntime
    };
    expect(conversationSandboxProfile(input).maxMemoryBytes).toBe(1024 ** 3);
    expect(
      conversationSandboxProfile({ ...input, maxMemoryBytes: 1536 * 1024 ** 2 }).maxMemoryBytes
    ).toBe(1536 * 1024 ** 2);
    expect(conversationSandboxProfile(input).runtime).toBeUndefined();
    expect(
      conversationSandboxProfile({
        ...input,
        connectorMounts: [
          { physicalPath: '/var/office', logicalPath: '/connectors/office', writable: false }
        ]
      }).runtime
    ).toEqual(packageRuntime);
  });
  it('compiles Node-owned directories and compatibility aliases into generic mounts', () => {
    expect(
      conversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        sourceWorkspacePath: '/home/templates/project',
        filesDirectory: '/var/lib/mar/conversation/files',
        workDirectory: '/var/lib/mar/conversation/work',
        connectorMounts: [
          {
            logicalPath: '/connectors/custom-office',
            physicalPath: '/var/lib/mar/packages/office',
            writable: false
          }
        ],
        generatedImagesDirectory: '/var/lib/mar/session/generated_images',
        generatedImagesLogicalPath:
          '/home/mar/.mar/agent/sessions/session-current/generated_images',
        temporaryDirectory: '/var/tmp/mar-conversation',
        networkMode: 'NONE'
      })
    ).toEqual({
      policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
      maxMemoryBytes: 1024 ** 3,
      networkMode: 'NONE',
      commands: expect.arrayContaining([
        expect.objectContaining({ name: 'rg' }),
        expect.objectContaining({ name: 'ffmpeg' })
      ]),
      mounts: [
        {
          source: '/var/lib/mar/template',
          destination: '/workspace',
          access: 'READ_ONLY'
        },
        {
          source: '/var/lib/mar/template',
          destination: '/home/templates/project',
          access: 'READ_ONLY'
        },
        {
          source: '/var/lib/mar/conversation/files',
          destination: '/home/templates/project/files',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/conversation/work',
          destination: '/home/templates/project/work',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/session/generated_images',
          destination: '/home/mar/.mar/agent/sessions/session-current/generated_images',
          access: 'READ_ONLY'
        },
        {
          source: '/var/lib/mar/conversation/files',
          destination: '/workspace/files',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/conversation/work',
          destination: '/workspace/work',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/packages/office',
          destination: '/connectors/custom-office',
          access: 'READ_ONLY'
        }
      ],
      temporaryDirectory: {
        kind: 'MOUNT',
        source: '/var/tmp/mar-conversation'
      },
      workingDirectory: { kind: 'REQUEST' }
    });
  });

  it('omits optional aliases and rejects an incomplete generated-image mount', () => {
    expect(
      conversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        filesDirectory: '/var/lib/mar/conversation/files',
        workDirectory: '/var/lib/mar/conversation/work',
        temporaryDirectory: '/var/tmp/mar-conversation',
        networkMode: 'UNRESTRICTED'
      })
    ).toMatchObject({
      networkMode: 'UNRESTRICTED',
      mounts: [
        { destination: '/workspace', access: 'READ_ONLY' },
        { destination: '/workspace/files', access: 'READ_WRITE' },
        { destination: '/workspace/work', access: 'READ_WRITE' }
      ]
    });

    expect(() =>
      conversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        filesDirectory: '/var/lib/mar/conversation/files',
        workDirectory: '/var/lib/mar/conversation/work',
        connectorMounts: [
          {
            logicalPath: '/connectors/custom-office',
            physicalPath: '/var/lib/mar/packages/office',
            writable: false
          }
        ],
        generatedImagesDirectory: '/var/lib/mar/session/generated_images',
        temporaryDirectory: '/var/tmp/mar-conversation',
        networkMode: 'NONE'
      })
    ).toThrow('SANDBOX_POLICY_INVALID');
  });

  it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
    'probes the same hosted mount, overlay, persistent tmp and request cwd policy',
    async () => {
      await expect(probeBubblewrap()).resolves.toMatchObject({
        available: true,
        version: expect.any(String)
      });
    }
  );
});
