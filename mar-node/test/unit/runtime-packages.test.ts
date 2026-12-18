import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as sdkHost from '@myagentroam/agent/host';
import { bundledFfmpegPath, LocalAgentHost } from '@myagentroam/agent/host';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import {
  hostedPackages,
  packageEnvironment,
  publicRuntime,
  publishedPackages,
  workspacePackages
} from '../../src/runner/mar-agent/runtime-packages.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';
import { resolveMarAgentHostRuntimeConfiguration } from '../../src/runner/mar-agent/session-runtime.js';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture(version = '3.11') {
  const dir = await mkdtemp(join(tmpdir(), 'node-packages-'));
  roots.push(dir);
  const root = join(dir, '.mar', 'packages');
  for (const sub of [
    'apps',
    'bin',
    'share',
    'lib',
    'python/' + version + '/bin',
    'python/0.0',
    'npm/node_modules/.bin',
    'npm/node_modules/fixture',
    'private'
  ])
    await mkdir(join(root, sub), { recursive: true, mode: 0o755 });
  await writeFile(join(root, 'apps/greet'), '#!/bin/sh\necho OK\n', { mode: 0o755 });
  await symlink('../apps/greet', join(root, 'bin/greet'));
  await writeFile(join(root, 'npm/node_modules/fixture/index.js'), "module.exports='shared'");
  await writeFile(join(root, 'npm/.npmrc'), 'private');
  await writeFile(join(root, 'python', version, 'example.py'), "value='shared'");
  return { root, dir };
}
it('does not advertise a command whose directory cannot be put on PATH', async () => {
  const dir = await mkdtemp(join(tmpdir(), process.platform === 'win32' ? 'media;' : 'media:'));
  roots.push(dir);
  const file = join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  await writeFile(file, '', { mode: 0o755 });
  const resolver = vi.spyOn(sdkHost, 'bundledFfmpegPath').mockReturnValue(file);
  try {
    const config = await resolveMarAgentHostRuntimeConfiguration();
    expect(config.commandPath).not.toContain(dir);
    expect(config.guaranteedCommands).not.toHaveProperty('ffmpeg');
    expect(config.guaranteedCommands).toHaveProperty('rg');
  } finally {
    resolver.mockRestore();
  }
});
it('does not replace login search paths when packages are absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'node-empty-packages-'));
  roots.push(dir);
  expect(await workspacePackages({ PATH: '/bin' }, join(dir, 'missing'), dir)).toEqual({
    MAR_PACKAGES_HOME: join(dir, '.mar', 'packages'),
    PATH: '/bin'
  });
});
it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))(
  'keeps Node CLI and bundled search paths out of the initial login environment',
  async () => {
    const config = await resolveMarAgentHostRuntimeConfiguration({ PATH: '/bin' });
    expect(config.environment.PATH).toBe('/bin');
    expect(config.commandPath?.split(':')[0] + '/ffmpeg').toBe(bundledFfmpegPath());
    expect(config.commandPath).toMatch(/:\/bin:.*ripgrep/u);
  }
);
it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))(
  'retains Node commands after a login profile resets PATH without packages',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'node-path-login-'));
    roots.push(home);
    const bin = join(home, 'tools');
    await mkdir(bin);
    await writeFile(join(bin, 'node-path-test'), '#!/bin/sh\necho node-command\n', { mode: 0o755 });
    await writeFile(join(home, '.bashrc'), 'export PATH=/profile:/bin\n');
    const config = await resolveMarAgentHostRuntimeConfiguration({
      HOME: home,
      PATH: '/bin:' + bin
    });
    const base = { ...config.environment, SHELL: '/bin/bash' };
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace: home,
      environment: base,
      loginPathPrefix: config.loginPathPrefix
    });
    const context = {
      sessionId: 'session',
      executionId: 'execution',
      claimExecutionScope: true,
      mode: 'run',
      signal: AbortSignal.timeout(8000)
    } as const;
    const binding = host.bindExecutionExtensions({
      environment: await workspacePackages(
        { PATH: config.commandPath },
        join(home, 'absent'),
        home
      ),
      appendSearchPaths: ['PATH']
    });
    try {
      await host.listExecutionExtensions(context);
      const result = await host.executeTool(
        {
          name: 'run_command',
          arguments: {
            command:
              'command -v ffmpeg; echo "$PATH"; ffmpeg -version >/dev/null && node-path-test',
            yieldMs: 5000
          }
        },
        context
      );
      await writeFile(join(home, '.bashrc'), 'ffmpeg() { echo profile; }\n');
      const audio = await host.executeTool(
        {
          name: 'run_command',
          arguments: {
            login: false,
            command: 'command -v ffmpeg && ffmpeg -version >/dev/null',
            yieldMs: 5000
          }
        },
        context
      );
      expect(audio.data).toMatchObject({ exitCode: 0, stdout: bundledFfmpegPath() + '\n' });
      expect(result.data).toMatchObject({
        exitCode: 0,
        stdout: [
          bundledFfmpegPath(),
          config.loginPathPrefix +
            ':/profile:' +
            config.commandPath!.slice(config.loginPathPrefix.length + 1),
          'node-command',
          ''
        ].join('\n')
      });
    } finally {
      host.unbindExecutionMcp(binding);
      await host.dispose();
    }
  }
);
it.skipIf(process.platform !== 'linux')(
  'does not advertise missing or redirected command directories in hosted search paths',
  async () => {
    const { root } = await fixture();
    await rm(join(root, 'python/3.11/bin'), { recursive: true });
    await rm(join(root, 'npm/node_modules/.bin'), { recursive: true });
    await symlink('/tmp', join(root, 'npm/node_modules/.bin'));
    const runtime = await publicRuntime(root, '3.11');
    expect(runtime?.searchPaths).toMatchObject({
      PATH: ['bin'],
      PYTHONPATH: ['python/3.11'],
      NODE_PATH: ['npm/node_modules']
    });
  }
);
it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))(
  'lets a project replace or remove shared Python paths even after login initialization',
  async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, '.bashrc'), 'export PYTHONPATH=/profile\n');
    const base = { HOME: dir, SHELL: '/bin/bash', PATH: '/usr/bin:/bin' };
    const host = new LocalAgentHost({ homeDirectory: dir, workspace: dir, environment: base });
    const context = {
      sessionId: 'session',
      executionId: 'execution',
      claimExecutionScope: true,
      mode: 'run',
      signal: AbortSignal.timeout(10000)
    } as const;
    const operation = {
      ...context,
      actor: 'sdk',
      entry: 'native-api',
      sessionEpoch: 1,
      operationId: 'project-env'
    } as const;
    const binding = host.bindExecutionExtensions({
      environment: packageEnvironment(base, root, '3.11'),
      appendSearchPaths: ['PATH', 'PYTHONPATH']
    });
    const paths = async (login: boolean) => {
      const result = await host.executeTool(
        {
          name: 'run_command',
          arguments: {
            command: 'printf "%s" "${PYTHONPATH-unset}|$PATH"',
            login,
            yieldMs: 5000
          }
        },
        context
      );
      return result.data;
    };
    try {
      await host.listExecutionExtensions(context);
      expect(await paths(true)).toMatchObject({
        stdout: expect.stringContaining(`/profile:${root}/python/3.11|`)
      });
      const env = host.extensionPorts.environment!;
      await env.set({ key: 'PATH', value: '/project/bin' }, operation);
      await env.set({ key: 'PYTHONPATH', value: '/project/src' }, operation);
      expect(await paths(true)).toMatchObject({ exitCode: 0, stdout: '/project/src|/project/bin' });
      await env.set({ key: 'PYTHONPATH' }, operation);
      for (const login of [true, false])
        expect(await paths(login)).toMatchObject({ exitCode: 0, stdout: 'unset|/project/bin' });
    } finally {
      host.unbindExecutionMcp(binding);
      await host.dispose();
    }
  }
);
it.skipIf(process.platform === 'win32')(
  'reuses packages across workspaces without replacing existing paths or changing cwd',
  async () => {
    const { dir, root } = await fixture();
    const env = packageEnvironment(
      { PATH: '/usr/bin:/bin', PYTHONPATH: '/old', NODE_PATH: '/other' },
      root,
      '3.11'
    );
    expect(env['PYTHONPATH']).toBe('/old:' + root + '/python/3.11');
    expect(env['NODE_PATH']).toBe('/other:' + root + '/npm/node_modules');
    expect(env['PATH']).toBe(
      '/usr/bin:/bin:' +
        root +
        '/bin:' +
        root +
        '/python/3.11/bin:' +
        root +
        '/npm/node_modules/.bin'
    );
    expect(env['XDG_DATA_DIRS']).toBe('/usr/local/share:/usr/share:' + root + '/share');
    const prior = {
      PATH: '/bin::/bin',
      NODE_PATH: '/custom:/custom',
      PYTHONPATH: '/python',
      XDG_DATA_DIRS: '/data'
    };
    const appended = packageEnvironment(prior, root, '3.11');
    for (const [key, value] of Object.entries(prior))
      expect(appended[key]?.startsWith(value + ':')).toBe(true);
    expect(packageEnvironment(appended, root, '3.11')).toEqual(appended);
    for (const name of ['a', 'b']) {
      const cwd = join(dir, name);
      await mkdir(cwd);
      const result = execFileSync(process.execPath, ['-e', "console.log(require('fixture'))"], {
        env,
        cwd,
        encoding: 'utf8'
      });
      expect(result.trim()).toBe('shared');
      expect(execFileSync('greet', [], { env, cwd, encoding: 'utf8' }).trim()).toBe('OK');
      expect(existsSync(join(cwd, 'node_modules'))).toBe(false);
    }
    expect(packageEnvironment({}, root, undefined)).not.toHaveProperty('PYTHONPATH');
    const resolved = await workspacePackages({ PATH: '/usr/bin:/bin' }, join(dir, 'missing'), dir);
    expect(resolved['NODE_PATH']).toBe(join(root, 'npm/node_modules'));
    expect(resolved['MAR_PACKAGES_HOME']).toBe(root);
    const unsafe = join(dir, 'other:bin');
    const unsafeRoot = join(unsafe, '.mar', 'packages');
    await mkdir(unsafeRoot, { recursive: true });
    expect(await workspacePackages({}, join(dir, 'missing'), unsafe)).toEqual({
      MAR_PACKAGES_HOME: unsafeRoot
    });
  }
);
it.skipIf(process.platform !== 'linux')(
  'does not trust a writable or redirected publication',
  async () => {
    const { dir, root } = await fixture();
    await chmod(root, 0o777);
    expect(await publishedPackages(root)).toBeUndefined();
    const link = join(dir, 'current');
    await symlink('/usr', link);
    expect(await publishedPackages(link)).toBeUndefined();
    expect(await publishedPackages(join(dir, 'missing'))).toBeUndefined();
  }
);
it.skipIf(process.platform !== 'linux')(
  'mounts only node_modules for an npm-only installation and rechecks the system entry each run',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'node-npm-'));
    roots.push(home);
    const entry = join(home, 'system');
    vi.stubEnv('HOME', home);
    const initial = await workspacePackages({}, entry);
    expect(initial['MAR_PACKAGES_HOME']).toBe(join(home, '.mar/packages'));
    const source = join(initial['MAR_PACKAGES_HOME']!, 'npm/node_modules');
    expect(await hostedPackages(entry)).toBeUndefined();
    await mkdir(source, { recursive: true, mode: 0o700 });
    expect(await hostedPackages(entry)).toMatchObject({
      directories: [{ source, path: 'npm/node_modules' }],
      searchPaths: { NODE_PATH: ['npm/node_modules'], PATH: [], PYTHONPATH: [] }
    });
    await mkdir(entry);
    expect(await hostedPackages(entry, home)).toBeUndefined();
  }
);
it.skipIf(process.platform !== 'linux')(
  'rejects unsafe personal paths and never falls through a broken publication',
  async () => {
    const { dir: home, root: personal } = await fixture();
    const entry = join(home, 'system');
    expect(await hostedPackages(entry, home)).toBeDefined();
    await symlink(join(home, 'missing'), entry);
    expect(await hostedPackages(entry, home)).toBeUndefined();
    await rm(entry);
    await chmod(join(personal, 'npm/node_modules'), 0o777);
    expect(await hostedPackages(entry, home)).toBeUndefined();
    await chmod(join(personal, 'npm/node_modules'), 0o755);
    await rename(personal, join(home, 'other'));
    await symlink(join(home, 'other'), personal);
    expect(await hostedPackages(entry, home)).toBeUndefined();
  }
);
it.skipIf(
  process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') || !existsSync('/usr/bin/python3')
)(
  'reuses workspace-installed commands, Python and CommonJS read-only in hosted conversations',
  async () => {
    // Use the sandbox interpreter even when the test runner has an active virtualenv.
    const path = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    vi.stubEnv('PATH', path);
    const version = execFileSync(
      'python3',
      ['-I', '-S', '-c', 'import sys;print("%d.%d" % sys.version_info[:2])'],
      {
        encoding: 'utf8'
      }
    ).trim();
    const { dir: home, root: personal } = await fixture(version);
    const entry = join(home, 'system');
    vi.stubEnv('HOME', home);
    const workspace = await workspacePackages(
      { PATH: path, HOME: join(home, 'workspace-home') },
      entry
    );
    expect(workspace['MAR_PACKAGES_HOME']).toBe(personal);
    // Simulate a workspace installing new modules after its environment was resolved.
    await writeFile(
      join(workspace['NODE_PATH']!, 'fixture/index.js'),
      "module.exports='workspace'"
    );
    await writeFile(join(workspace['PYTHONPATH']!, 'example.py'), "value='workspace'");
    const runtime = await hostedPackages(entry);
    expect(runtime?.directories.map((d) => d.path).sort()).toEqual([
      'apps',
      'bin',
      'lib',
      'npm/node_modules',
      'python/' + version,
      'share'
    ]);
    for (const dir of [
      'template/files',
      'template/scratch',
      'sandbox-home',
      'files',
      'scratch',
      'tmp',
      'office'
    ])
      await mkdir(join(home, dir), { recursive: true });
    const input = {
      workspaceDirectory: join(home, 'template'),
      sandboxHomeDirectory: join(home, 'sandbox-home'),
      filesDirectory: join(home, 'files'),
      scratchDirectory: join(home, 'scratch'),
      temporaryDirectory: join(home, 'tmp'),
      networkMode: 'NONE' as const,
      packageRuntime: runtime!
    };
    expect(conversationSandboxProfile(input).runtime).toBeUndefined();
    const profile = conversationSandboxProfile({
      ...input,
      connectorMounts: [
        { physicalPath: join(home, 'office'), logicalPath: '/connectors/office', writable: false }
      ]
    });
    const child = await new BubblewrapSandboxExecutor({ profile }).spawn({
      shell: '/bin/bash',
      shellLogin: true,
      cwd: input.workspaceDirectory,
      environment: {},
      detached: true,
      command: [
        'test "$MAR_PACKAGES_HOME" = /runtime/packages',
        'test "$XDG_DATA_DIRS" = /usr/local/share:/usr/share:/runtime/packages/share',
        `case "$PATH" in *:/usr/bin:*:/runtime/packages/bin:/runtime/packages/python/${version}/bin:/runtime/packages/npm/node_modules/.bin) true;; *) false;; esac`,
        'for tool in rg ctags ffmpeg; do test "$(command -v "$tool")" = "/runtime/.commands/$tool" || exit 1; done',
        'rg --version >/dev/null && ctags --version >/dev/null && ffmpeg -version >/dev/null',
        'test ! -e /runtime/packages/npm/.npmrc',
        'test ! -e /runtime/packages/private',
        'test ! -e /runtime/packages/python/0.0',
        '! touch /runtime/packages/bin/write 2>/dev/null',
        '! touch /runtime/packages/npm/node_modules/write 2>/dev/null',
        `! touch /runtime/packages/python/${version}/write 2>/dev/null`,
        'touch /workspace/files/output',
        'greet',
        'python3 -B -c "import example;print(example.value)"',
        'node -e "console.log(require(\'fixture\'))"'
      ].join(' && ')
    });
    let output = '';
    child.stdout.on('data', (data: Buffer) => {
      output += data.toString();
    });
    child.stderr.resume();
    child.stdin.end();
    expect(await new Promise((resolve) => child.once('close', resolve))).toBe(0);
    expect(output.trim()).toBe('OK\nworkspace\nworkspace');
  }
);
