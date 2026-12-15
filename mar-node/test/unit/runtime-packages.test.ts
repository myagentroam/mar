import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as sdkHost from '@myagentroam/agent/host';
import { bundledFfmpegPath, LocalAgentHost } from '@myagentroam/agent/host';
import {
  BubblewrapSandboxExecutor,
  LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION
} from '@myagentroam/agent/sandbox/linux';
import {
  packageEnvironment,
  publicRuntime,
  publishedPackages,
  workspacePackages
} from '../../src/runner/mar-agent/runtime-packages.js';
import { bundledCommands } from '../../src/bundled-commands.js';
import { resolveMarAgentHostRuntimeConfiguration } from '../../src/runner/mar-agent/session-runtime.js';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'node-packages-'));
  roots.push(dir);
  const root = join(dir, 'packages');
  for (const sub of [
    'apps',
    'bin',
    'share',
    'lib',
    'python/3.11/bin',
    'python/3.12',
    'npm/node_modules/.bin',
    'npm/node_modules/fixture',
    'private'
  ])
    await mkdir(join(root, sub), { recursive: true });
  await writeFile(join(root, 'apps/greet'), '#!/bin/sh\necho OK\n', { mode: 0o755 });
  await symlink('../apps/greet', join(root, 'bin/greet'));
  await writeFile(join(root, 'npm/node_modules/fixture/index.js'), "module.exports='shared'");
  await writeFile(join(root, 'npm/.npmrc'), 'private');
  await writeFile(join(root, 'python/3.11/example.py'), "value='shared'");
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
  const home = join(dir, 'empty');
  expect(await workspacePackages({ PATH: '/bin' }, home)).toEqual({
    MAR_PACKAGES_HOME: home,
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
      environment: await workspacePackages({ PATH: config.commandPath }, join(home, 'absent')),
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
    const resolved = await workspacePackages({ PATH: '/usr/bin:/bin' }, root);
    expect(resolved['NODE_PATH']).toBe(join(root, 'npm/node_modules'));
    expect(resolved['MAR_PACKAGES_HOME']).toBe(root);
    const unsafe = join(dir, 'other:bin');
    await mkdir(unsafe);
    expect(await workspacePackages({}, unsafe)).toEqual({ MAR_PACKAGES_HOME: unsafe });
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
it.skipIf(
  process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') || !existsSync('/usr/bin/python3')
)(
  'loads native commands, Python and CommonJS from the same read-only runtime without exposing configuration',
  async () => {
    const { root } = await fixture();
    const runtime = await publicRuntime(root, '3.11');
    expect(runtime?.directories.map((d) => d.path).sort()).toEqual([
      'apps',
      'bin',
      'lib',
      'npm/node_modules',
      'python/3.11',
      'share'
    ]);
    const child = await new BubblewrapSandboxExecutor({
      profile: {
        policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
        commands: bundledCommands(),
        runtime: runtime!
      }
    }).spawn({
      shell: '/bin/bash',
      shellLogin: true,
      cwd: '/',
      environment: {},
      detached: true,
      command: [
        'test "$MAR_PACKAGES_HOME" = /runtime/packages',
        'test "$XDG_DATA_DIRS" = /usr/local/share:/usr/share:/runtime/packages/share',
        'case "$PATH" in *:/usr/bin:*:/runtime/packages/bin:/runtime/packages/python/3.11/bin:/runtime/packages/npm/node_modules/.bin) true;; *) false;; esac',
        'for tool in rg ctags ffmpeg; do test "$(command -v "$tool")" = "/runtime/.commands/$tool" || exit 1; done',
        'rg --version >/dev/null && ctags --version >/dev/null && ffmpeg -version >/dev/null',
        'test ! -e /runtime/packages/npm/.npmrc',
        'test ! -e /runtime/packages/private',
        'test ! -e /runtime/packages/python/3.12',
        '! touch /runtime/packages/bin/write 2>/dev/null',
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
    expect(output.trim()).toBe('OK\nshared\nshared');
  }
);
