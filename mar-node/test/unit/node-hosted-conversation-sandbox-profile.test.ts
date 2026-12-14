import { existsSync } from 'node:fs';
import { LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION } from '@myagentroam/agent/sandbox/linux';
import { describe, expect, it } from 'vitest';
import { probeBubblewrap } from '../../src/service/conversation-hosting-capability-service.js';
import { hostedConversationSandboxProfile } from '../../src/hosting/hosted-conversation-sandbox-profile.js';

describe('hosted conversation sandbox profile', () => {
  it('withholds the shared runtime without admitted connector mounts', () => {
    const packageRuntime = {
      name: 'packages',
      directories: [{ path: 'bin', source: '/opt/mar/packages/bin' }],
      searchPaths: { PATH: ['bin'] }
    };
    const input = {
      workspaceDirectory: '/var/template',
      inboxDirectory: '/var/inbox',
      outputDirectory: '/var/output',
      temporaryDirectory: '/var/temp',
      networkMode: 'NONE' as const,
      packageRuntime
    };
    expect(hostedConversationSandboxProfile(input).runtime).toBeUndefined();
    expect(
      hostedConversationSandboxProfile({
        ...input,
        connectorMounts: [
          { physicalPath: '/var/office', logicalPath: '/connectors/office', writable: false }
        ]
      }).runtime
    ).toEqual(packageRuntime);
  });
  it('compiles Node-owned directories and compatibility aliases into generic mounts', () => {
    expect(
      hostedConversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        sourceWorkspacePath: '/home/templates/project',
        inboxDirectory: '/var/lib/mar/conversation/inbox',
        outputDirectory: '/var/lib/mar/conversation/output',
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
          source: '/var/lib/mar/conversation/inbox',
          destination: '/home/templates/project/inbox',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/conversation/output',
          destination: '/home/templates/project/output',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/session/generated_images',
          destination: '/home/mar/.mar/agent/sessions/session-current/generated_images',
          access: 'READ_ONLY'
        },
        {
          source: '/var/lib/mar/conversation/inbox',
          destination: '/workspace/inbox',
          access: 'READ_WRITE'
        },
        {
          source: '/var/lib/mar/conversation/output',
          destination: '/workspace/output',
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
      hostedConversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        inboxDirectory: '/var/lib/mar/conversation/inbox',
        outputDirectory: '/var/lib/mar/conversation/output',
        temporaryDirectory: '/var/tmp/mar-conversation',
        networkMode: 'UNRESTRICTED'
      })
    ).toMatchObject({
      networkMode: 'UNRESTRICTED',
      mounts: [
        { destination: '/workspace', access: 'READ_ONLY' },
        { destination: '/workspace/inbox', access: 'READ_WRITE' },
        { destination: '/workspace/output', access: 'READ_WRITE' }
      ]
    });

    expect(() =>
      hostedConversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        inboxDirectory: '/var/lib/mar/conversation/inbox',
        outputDirectory: '/var/lib/mar/conversation/output',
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
