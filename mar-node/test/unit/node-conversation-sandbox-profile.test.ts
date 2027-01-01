import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { helpCatalog } from '../../src/hosting/conversation-help.js';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';
import { existsSync } from 'node:fs';
import { LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION } from '@myagentroam/agent/sandbox/linux';
import { describe, expect, it } from 'vitest';
import { probeBubblewrap } from '../../src/service/conversation-hosting-capability-service.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';

describe('hosted conversation sandbox profile', () => {
  it('changes the loaded Skill owner when switching Help editions', () => {
    const zh = helpCatalog(join('help', 'zh-CN'));
    const en = helpCatalog(join('help', 'en-US'));
    expect(zh.source).not.toBe(en.source);
    expect(zh.source).toContain('zh-CN');
    expect(zh.source).toBe(helpCatalog(join('other', 'zh-CN')).source);
  });
  it('only forwards the trusted Web context to hosted messages', () => {
    const body = { __conversationWeb: { locale: 'en-US', origin: 'https://other.example' } };
    const conversationWeb = { locale: 'zh-CN' as const, origin: 'https://mar.example' };
    const prepared = { dispatchHints: { conversationWeb } };
    for (const operation of ['session.message', 'conversation.runtime.watch'])
      expect(projectPreparedExecution(operation, body, prepared, undefined)).not.toHaveProperty(
        '__conversationWeb'
      );
    expect(
      projectPreparedExecution('conversation.runtime.message', body, prepared, undefined)
    ).toEqual({ __conversationWeb: conversationWeb });
    expect(
      projectPreparedExecution('conversation.runtime.message', body, undefined, undefined)
    ).toEqual({});
  });
  it('withholds the shared runtime without admitted connector mounts', () => {
    const packageRuntime = {
      name: 'packages',
      directories: [{ path: 'bin', source: '/opt/mar/packages/bin' }],
      searchPaths: { PATH: ['bin'] }
    };
    const input = {
      workspaceDirectory: '/var/template',
      sandboxHomeDirectory: '/var/sandbox-home',
      filesDirectory: '/var/files',
      scratchDirectory: '/var/scratch',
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
        sandboxHomeDirectory: '/var/sandbox-home',
        filesDirectory: '/var/lib/mar/conversation/files',
        scratchDirectory: '/var/lib/mar/conversation/scratch',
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
      persistentHomeDirectory: '/var/sandbox-home',
      policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
      maxMemoryBytes: 1024 ** 3,
      memoryLimitMode: 'BEST_EFFORT',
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
          source: '/var/lib/mar/conversation/scratch',
          destination: '/home/templates/project/scratch',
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
          source: '/var/lib/mar/conversation/scratch',
          destination: '/workspace/scratch',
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
        sandboxHomeDirectory: '/var/sandbox-home',
        filesDirectory: '/var/lib/mar/conversation/files',
        scratchDirectory: '/var/lib/mar/conversation/scratch',
        temporaryDirectory: '/var/tmp/mar-conversation',
        networkMode: 'UNRESTRICTED'
      })
    ).toMatchObject({
      networkMode: 'UNRESTRICTED',
      mounts: [
        { destination: '/workspace', access: 'READ_ONLY' },
        { destination: '/workspace/files', access: 'READ_WRITE' },
        { destination: '/workspace/scratch', access: 'READ_WRITE' }
      ]
    });

    expect(() =>
      conversationSandboxProfile({
        workspaceDirectory: '/var/lib/mar/template',
        sandboxHomeDirectory: '/var/sandbox-home',
        filesDirectory: '/var/lib/mar/conversation/files',
        scratchDirectory: '/var/lib/mar/conversation/scratch',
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

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'isolates Chat Help across languages and keeps the selected tree read-only',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-help-'));
    try {
      const directory = async (name: string) => {
        const path = join(root, name);
        await mkdir(path);
        return path;
      };
      const [
        workspaceDirectory,
        sandboxHomeDirectory,
        filesDirectory,
        scratchDirectory,
        temporaryDirectory,
        zh,
        en
      ] = await Promise.all([
        directory('workspace'),
        directory('home'),
        directory('sandbox-files'),
        directory('scratch'),
        directory('tmp'),
        directory('zh-CN'),
        directory('en-US')
      ]);
      await mkdir(join(workspaceDirectory, 'files'));
      await mkdir(join(workspaceDirectory, 'scratch'));
      const base = {
        workspaceDirectory,
        sandboxHomeDirectory,
        filesDirectory,
        scratchDirectory,
        temporaryDirectory,
        networkMode: 'NONE' as const
      };
      const executors = [];
      for (const [physicalPath, value] of [
        [zh, 'zh-CN'],
        [en, 'en-US']
      ] as const) {
        await writeFile(join(physicalPath, 'pages.tsv'), value);
        const profile = conversationSandboxProfile({
          ...base,
          helpMount: { physicalPath, logicalPath: '/mar-help', writable: false }
        });
        const executor = new BubblewrapSandboxExecutor({ profile });
        executors.push(executor);
        const child = await executor.spawn({
          command:
            'test "$(cat /mar-help/pages.tsv)" = ' +
            value +
            ' && ! (echo x > /mar-help/new) && test ! -d /workspace/mar-help && test ! -d /mar-help/en-US',
          cwd: workspaceDirectory,
          shell: '/bin/bash',
          environment: {},
          detached: true
        });
        child.stdout.resume();
        child.stderr.resume();
        child.stdin.end();
        expect(await new Promise((resolve) => child.once('close', resolve))).toBe(0);
      }
      expect(executors[0]!.compatibleWith(executors[1]!)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
