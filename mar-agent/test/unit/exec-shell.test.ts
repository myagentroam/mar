import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { execToolDefinition, execToolInput } from '../../src/tools/local/exec.js';
import type { ExecResult } from '../../src/tools/contracts.js';
import type { ExtensionOperationContext } from '../../src/extensions/operation.js';
import { prepareLocalShellProcess } from '../../src/host/local-shell.js';
import type { LocalProcessSpawnRequest } from '../../src/host/local-process-executor.js';
import { LocalSessionEnvironment } from '../../src/host/local-session-environment.js';

const roots: string[] = [];
const hosts: LocalAgentHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(environment: NodeJS.ProcessEnv = {}, loginPathPrefix = '') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mar-exec-shell-')));
  roots.push(root);
  const home = join(root, 'home');
  const workspace = join(root, "workspace with 'quotes'");
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const host = new LocalAgentHost({
    homeDirectory: home,
    loginPathPrefix,
    workspace,
    environment: { HOME: home, PATH: '/usr/bin:/bin', ...environment }
  });
  hosts.push(host);
  return { home, workspace, host };
}

async function exec(host: LocalAgentHost, command: string, login?: boolean) {
  const result = await host.executeTool(
    {
      name: 'run_command',
      arguments: { command, yieldMs: 5_000, ...(login === undefined ? {} : { login }) }
    },
    {
      sessionId: 'session',
      executionId: 'execution',
      mode: 'run',
      signal: AbortSignal.timeout(10_000)
    }
  );
  const data = result.data as ExecResult;
  expect(data.status).toBe('completed');
  return data;
}

const operation: ExtensionOperationContext = {
  sessionId: 'session',
  executionId: 'execution',
  operationId: 'environment',
  sessionEpoch: 1,
  actor: 'sdk',
  entry: 'native-api',
  signal: new AbortController().signal
};

describe('exec login input', () => {
  it('publishes login with a true default and accepts explicit false', () => {
    expect(execToolDefinition.inputSchema.properties).toMatchObject({
      login: { type: 'boolean', default: true }
    });
    expect(execToolInput('run_command', { command: 'echo test', login: false })).toMatchObject({
      login: false
    });
  });

  it.each(['true', 1, {}, []].map((value) => [value]))(
    'rejects a non-boolean login value: %j',
    (login) => {
      expect(() => execToolInput('run_command', { command: 'echo test', login })).toThrow();
    }
  );
});

describe('executor Shell command preparation', () => {
  const request: LocalProcessSpawnRequest = {
    command: 'echo test',
    shell: '/bin/bash',
    shellLogin: true,
    cwd: '/workspace',
    environment: { HOME: '/home/test', PATH: '/usr/bin:/bin' },
    detached: true
  };

  it.each(['bash', 'zsh', 'sh'])('uses native login flags for %s', (shell) => {
    const prepared = prepareLocalShellProcess({ ...request, shell: `/bin/${shell}` }, 'linux');
    expect(prepared).toMatchObject({ command: `/bin/${shell}`, shell: false });
    expect(prepared.args?.[0]).toBe('-lc');
    expect(prepared.args?.[1]).toContain('echo test');
    expect(prepared.args?.[1]).not.toContain('/home/test');
  });

  it.each(['pwsh.exe', 'powershell.exe'])(
    'loads native profiles for %s and can disable them',
    (shell) => {
      const native = { ...request, shell: `C:\\Shell\\${shell}` };
      expect(prepareLocalShellProcess(native, 'win32')).toMatchObject({
        command: native.shell,
        args: ['-Command', 'echo test'],
        shell: false
      });
      expect(prepareLocalShellProcess({ ...native, shellLogin: false }, 'win32')).toMatchObject({
        args: ['-NoProfile', '-Command', 'echo test']
      });
    }
  );

  it.each(['pwsh.exe', 'powershell.exe'])(
    'bounds the fully quoted %s command line without changing script text',
    (shell) => {
      const native = {
        ...request,
        shell: `C:/Program Files/Shell/${shell}`,
        shellLogin: false,
        environmentKeys: []
      };
      const command = `#${'x'.repeat(24574)}😀中文\r\n` + 'Write-Output "quoted"\n'.repeat(370);
      expect(command.length).toBeLessThan(32767);
      const prepared = prepareLocalShellProcess({ ...native, command }, 'win32');
      expect(prepared.args?.slice(0, 2)).toEqual(['-NoProfile', '-Command']);
      expect(prepared.args?.at(-1)?.length).toBeLessThan(2000);
      expect(prepared.args?.join(' ')).not.toContain('quoted');
      const pieces = prepared.environmentKeys!.map((k) => prepared.environment[k]!);
      expect(pieces.length).toBeGreaterThan(1);
      expect(pieces.every((v) => v.length < 32767 && Buffer.from(v).toString() === v)).toBe(true);
      expect(pieces.join('') === command).toBe(true);
      expect(prepared.args?.at(-1)).toContain(
        createHash('sha256').update(command, 'utf16le').digest('base64')
      );
      expect(native.environment).toEqual(request.environment);
    }
  );

  it('counts the shell path, flags, terminator and login restoration before launch', () => {
    const shell = 'pwsh.exe';
    const make = (n: number) =>
      prepareLocalShellProcess({ ...request, shell, command: 'x'.repeat(n) }, 'win32');
    const limit = 32767 - 'pwsh.exe -Command '.length - 1;
    expect(make(limit).args?.at(-1)?.length).toBe(limit);
    expect(make(limit + 1).args?.at(-1)?.length).toBeLessThan(2000);
    const command = 'x'.repeat(25842);
    const prepared = prepareLocalShellProcess(
      {
        ...request,
        shell,
        command,
        environmentOverrides: Object.fromEntries(
          Array.from({ length: 25 }, (_, i) => ['KEY_' + i, 'protected-value'])
        )
      },
      'win32'
    );
    expect(prepared.args?.at(-1)?.length).toBeLessThan(2000);
    const parts = Object.entries(prepared.environment)
      .filter(([key]) => key.includes('_SCRIPT_'))
      .map(([, v]) => v)
      .join('');
    expect(parts.endsWith(command)).toBe(true);
    expect(parts).not.toContain('protected-value');
    expect(parts).toContain('SetEnvironmentVariable');
  });

  it('accounts for doubled backslashes before quotes and at the end of a quoted argument', () => {
    for (const suffix of [' '.concat('\\'.repeat(5000)), '\\'.repeat(5000) + '"']) {
      const command = '#' + 'x'.repeat(24000) + suffix;
      const result = prepareLocalShellProcess(
        { ...request, command, shell: 'powershell.exe' },
        'win32'
      );
      expect(result.args?.at(-1)?.length).toBeLessThan(2000);
    }
  });

  it.each([34050, 48635, 100000])(
    'round-trips %i UTF-16 units without a shared environment or stdin transport',
    (length) => {
      const command = 'x'.repeat(length - 10) + '\\"😀中文\r\n'.padEnd(10, ' ');
      const native = { ...request, command, shell: 'pwsh.exe', environmentKeys: [] };
      const prepared = prepareLocalShellProcess(native, 'win32');
      expect(
        prepared.environmentKeys!.map((key) => prepared.environment[key]).join('') === command
      ).toBe(true);
      expect(prepared.environmentKeys).not.toEqual(
        prepareLocalShellProcess(native, 'win32').environmentKeys
      );
      expect(prepareLocalShellProcess(native, 'linux').args).toEqual(['-Command', command]);
      expect(
        prepareLocalShellProcess({ ...native, shell: 'cmd.exe' }, 'win32').command === command
      ).toBe(true);
      expect(native.environment).toEqual({ HOME: '/home/test', PATH: '/usr/bin:/bin' });
    }
  );

  // Run against each available engine. Linux with pwsh can exercise the loader
  // but only a Windows host exercises CreateProcessW itself.
  for (const shell of process.platform === 'win32' ? ['powershell.exe', 'pwsh.exe'] : ['pwsh']) {
    const available = process.env.PATH?.split(delimiter).some(
      (dir) => dir && existsSync(join(dir, shell))
    );
    it.skipIf(!available)(
      `executes a long script once with ${shell} and cleans transport before user code`,
      () => {
        const command = [
          `# ${'中文😀'.repeat(25000)}`,
          `if (Get-ChildItem Env:__MAR_SHELL_*_SCRIPT_*) { throw 'transport leak' }`,
          `if ($env:MAR_CHECK -ne 'check') { throw 'environment not restored' }`,
          `if ('😀中文'.Length -ne 4) { throw 'script corrupted' }`,
          `[Console]::WriteLine('once:' + [Console]::ReadLine())`,
          'exit 37'
        ].join('\r\n');
        const prepared = prepareLocalShellProcess(
          {
            ...request,
            shell,
            command,
            environment: { ...process.env },
            environmentOverrides: { MAR_CHECK: 'check' },
            shellLogin: false
          },
          'win32'
        );
        const run = () =>
          spawnSync(prepared.command, prepared.args, {
            env: prepared.environment,
            encoding: 'utf8',
            timeout: 10000,
            input: 'hello\n'
          });
        const result = run();
        expect(result.status, result.stderr).toBe(37);
        expect(result.stdout.trim()).toBe('once:hello');
        const key = Object.keys(prepared.environment).find((k) => k.endsWith('_SCRIPT_1'))!;
        // Alter one character in the comment; without a content check the script still runs.
        prepared.environment[key] = prepared.environment[key]!.replace('中文', '文字');
        const changed = run();
        expect(changed.status).toBe(1);
        expect(changed.stdout).not.toContain('once:');
        delete prepared.environment[key];
        const missing = run();
        expect(missing.status).toBe(1);
        expect(missing.stdout).not.toContain('once:');
      },
      35000
    );
  }

  it('preserves legacy requests, native processes, Cmd and unknown Shells', () => {
    const { shellLogin: _login, ...legacy } = request;
    for (const native of [
      { ...request, shell: false },
      legacy,
      { ...request, shell: 'cmd.exe' },
      { ...request, shell: '/custom/shell' }
    ]) {
      expect(prepareLocalShellProcess(native)).toBe(native);
    }
  });

  it('keeps protected values out of argv, preserves tombstones and cleans up private aliases', () => {
    const prepared = prepareLocalShellProcess({
      ...request,
      environmentOverrides: { MAR_SECRET: "private '$();\nvalue", MAR_DELETED: undefined },
      environmentKeys: []
    });
    expect(JSON.stringify(prepared.args)).not.toContain('private');
    expect(prepared.args?.[1]).toContain('unset MAR_DELETED');
    const aliases = Object.keys(prepared.environment).filter((key) =>
      key.startsWith('__MAR_SHELL_')
    );
    expect(aliases).toHaveLength(1);
    expect(prepared.environment[aliases[0]!]).toBe("private '$();\nvalue");
    expect(prepared.args?.[1]).toContain(`unset ${aliases[0]}`);
    expect(prepared.environmentKeys).toEqual(aliases);
  });

  it('normalizes Windows override names in the same order as the effective environment', async () => {
    const overlay = new LocalSessionEnvironment(
      { Path: 'base' },
      () => ({ PATH: 'execution' }),
      'win32'
    );
    await overlay.set({ key: 'Path', value: 'session' }, operation);
    const merged = overlay.forProcess({
      ...request,
      environment: { Path: 'base' },
      environmentOverrides: { PATH: 'explicit' },
      owner: { sessionId: 'session', executionId: 'execution' }
    });
    expect(merged.environment).toEqual({ PATH: 'explicit' });
    expect(merged.environmentOverrides).toEqual({ PATH: 'explicit' });
  });
});

describe.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))(
  'exec login shell initialization',
  () => {
    it.each(['.bash_profile', '.bash_login', '.profile'])(
      'loads the native login configuration %s and preserves the Workspace cwd',
      async (profile) => {
        const { home, workspace, host } = await fixture();
        await writeFile(join(home, profile), 'export MAR_PROFILE_VALUE=loaded\n');
        const result = await exec(
          host,
          'printf "%s\\n%s\\n" "$MAR_PROFILE_VALUE" "$PWD"; shopt -q login_shell'
        );
        expect(result).toMatchObject({ exitCode: 0, stdout: `loaded\n${workspace}\n` });
      }
    );

    it('uses Bash profile priority instead of sourcing every available profile', async () => {
      const { home, host } = await fixture();
      await Promise.all(
        ['.bash_profile', '.bash_login', '.profile'].map((profile) =>
          writeFile(join(home, profile), `export MAR_PROFILE_VALUE=${profile}\n`)
        )
      );
      expect(await exec(host, 'printf "%s" "$MAR_PROFILE_VALUE"')).toMatchObject({
        exitCode: 0,
        stdout: '.bash_profile'
      });
    });

    it('seeds an unguarded bashrc and can resolve its configured tool without bash -ic', async () => {
      const { home, host } = await fixture();
      const bin = join(home, 'bin');
      await mkdir(bin);
      await writeFile(join(bin, 'python2.7'), '#!/bin/sh\nprintf fixture-python\n', {
        mode: 0o755
      });
      await writeFile(join(home, '.bashrc'), 'export PATH="$HOME/bin:$PATH"\n');
      expect(await exec(host, 'python2.7')).toMatchObject({
        exitCode: 0,
        stdout: 'fixture-python'
      });
    });

    it('does not force interactivity or bypass bashrc early-return guards', async () => {
      const { home, host } = await fixture();
      await writeFile(
        join(home, '.bashrc'),
        'case $- in *i*) ;; *) return;; esac\nexport MAR_INTERACTIVE_ONLY=loaded\n'
      );
      expect(await exec(host, 'printf "%s" "${MAR_INTERACTIVE_ONLY-missing}"')).toMatchObject({
        exitCode: 0,
        stdout: 'missing'
      });
    });

    it('loads current configuration on every exec and supports login false', async () => {
      const { home, host } = await fixture();
      const profile = join(home, '.profile');
      await writeFile(profile, 'export MAR_PROFILE_VALUE=first\n');
      const command = 'printf "%s" "${MAR_PROFILE_VALUE-missing}"';
      expect((await exec(host, command)).stdout).toBe('first');
      await writeFile(profile, 'export MAR_PROFILE_VALUE=second\n');
      expect((await exec(host, command)).stdout).toBe('second');
      expect((await exec(host, command, false)).stdout).toBe('missing');
    });

    it('does not seed bashrc when BASH_ENV already supplies the noninteractive setup', async () => {
      const { home, host } = await fixture();
      const bashEnv = join(home, 'bash-env.sh');
      await writeFile(bashEnv, 'export MAR_PROFILE_VALUE=bash-env\n');
      await writeFile(join(home, '.bashrc'), 'export MAR_PROFILE_VALUE=bashrc\n');
      await host.extensionPorts.environment!.set({ key: 'BASH_ENV', value: bashEnv }, operation);
      expect((await exec(host, 'printf "%s" "$MAR_PROFILE_VALUE"')).stdout).toBe('bash-env');
    });

    it('restores priority directories after startup without overriding an explicit Session PATH', async () => {
      const prefix = "/bundled tools/it's literal $HOME";
      const { home, host } = await fixture({ TEST_PREFIX: prefix }, prefix);
      await writeFile(join(home, '.bashrc'), 'export PATH="/profile:/bin"\n');
      host.bindExecutionExtensions({
        environment: { PATH: prefix + ':/bin:/extra' },
        appendSearchPaths: ['PATH']
      });
      await host.listExecutionExtensions({
        sessionId: 'session',
        executionId: 'execution',
        claimExecutionScope: true
      });
      const command = 'printf "%s" "$PATH"';
      expect((await exec(host, command)).stdout).toBe(prefix + ':/profile:/bin:/extra');
      expect((await exec(host, command, false)).stdout).toBe(prefix + ':/bin:/extra');
      await writeFile(join(home, '.bashrc'), 'export PATH="$TEST_PREFIX:/profile:/bin"\n');
      expect((await exec(host, command)).stdout).toBe(prefix + ':/profile:/bin:/extra');
      await host.extensionPorts.environment!.set({ key: 'PATH', value: '/project' }, operation);
      expect((await exec(host, command)).stdout).toBe('/project');
    });

    it('appends execution search directories after login without replacing profile or Session paths', async () => {
      const { home, host } = await fixture({ NODE_PATH: '/original' });
      await writeFile(
        join(home, '.bashrc'),
        'if shopt -q login_shell; then case ":$PATH:" in *":/extra tools:"*) exit 91 ;; esac; fi\nexport PATH="/login:/usr/bin:/bin:/profile-bin"\nexport NODE_PATH="$NODE_PATH:/profile"\nexport PYTHONPATH="/from-login"\nexport XDG_DATA_DIRS="/custom"\n'
      );
      const additions = ['PATH', 'NODE_PATH', 'PYTHONPATH', 'XDG_DATA_DIRS'] as const;
      host.bindExecutionExtensions({
        environment: {
          PATH: '/usr/bin:/bin:/extra tools',
          NODE_PATH: '/original:/npm',
          PYTHONPATH: '/py',
          XDG_DATA_DIRS: '/usr/share:/share'
        },
        appendSearchPaths: additions
      });
      const catalog = await host.listExecutionExtensions({
        sessionId: 'session',
        executionId: 'execution',
        claimExecutionScope: true
      });
      expect(catalog).not.toHaveProperty('appendSearchPaths');
      const cmd = 'printf "%s" "$PATH|$NODE_PATH|$PYTHONPATH|$XDG_DATA_DIRS"';
      expect((await exec(host, cmd)).stdout).toBe(
        '/login:/usr/bin:/bin:/profile-bin:/extra tools|/original:/profile:/npm|/from-login:/py|/custom:/usr/share:/share'
      );
      expect((await exec(host, cmd, false)).stdout).toBe(
        '/usr/bin:/bin:/extra tools|/original:/npm|/py|/usr/share:/share'
      );
      await host.extensionPorts.environment!.set(
        { key: 'NODE_PATH', value: '/session' },
        operation
      );
      expect((await exec(host, 'printf "%s" "$NODE_PATH"')).stdout).toBe('/session');
    });

    it('reapplies execution and Session overrides and unset tombstones after startup', async () => {
      const { home, host } = await fixture();
      await writeFile(
        join(home, '.profile'),
        'export MAR_EXECUTION_VALUE=profile\nexport MAR_SESSION_VALUE=profile\nexport MAR_DELETED_VALUE=profile\n'
      );
      host.bindExecutionExtensions({
        environment: { MAR_EXECUTION_VALUE: 'execution', MAR_SESSION_VALUE: 'execution' }
      });
      await host.listExecutionExtensions({
        sessionId: 'session',
        executionId: 'execution',
        claimExecutionScope: true
      });
      await host.extensionPorts.environment!.set(
        { key: 'MAR_SESSION_VALUE', value: "session '$();\nvalue" },
        operation
      );
      await host.extensionPorts.environment!.set({ key: 'MAR_DELETED_VALUE' }, operation);
      expect(
        await exec(
          host,
          'printf "%s|%s|%s" "$MAR_EXECUTION_VALUE" "$MAR_SESSION_VALUE" "${MAR_DELETED_VALUE-missing}"'
        )
      ).toMatchObject({
        exitCode: 0,
        stdout: "execution|session '$();\nvalue|missing"
      });
    });

    it('does not trace private override values when a profile enables xtrace', async () => {
      const { home, host } = await fixture();
      await writeFile(join(home, '.profile'), 'set -x\n');
      await host.extensionPorts.environment!.set(
        { key: 'MAR_PRIVATE_VALUE', value: 'must-not-be-traced' },
        operation
      );
      const result = await exec(host, 'case $- in *x*) printf tracing-restored ;; esac');
      expect(result).toMatchObject({ exitCode: 0, stdout: 'tracing-restored' });
      expect(result.stderr).not.toContain('must-not-be-traced');
    });

    it('does not initialize a shell for native processes', async () => {
      const { home, host } = await fixture();
      await writeFile(join(home, '.profile'), 'export MAR_PROFILE_VALUE=profile\n');
      const handle = await host.extensionPorts.processes!.spawn(
        {
          executable: process.execPath,
          argv: ['-e', 'process.stdout.write(process.env.MAR_PROFILE_VALUE ?? "missing")']
        },
        operation
      );
      const chunks: Uint8Array[] = [];
      for await (const chunk of handle.stdout) chunks.push(chunk);
      expect(await handle.wait()).toMatchObject({ code: 0 });
      expect(Buffer.concat(chunks).toString()).toBe('missing');
    });

    it('accepts a readonly protected value when startup leaves its value unchanged', async () => {
      const { home, host } = await fixture();
      await writeFile(join(home, '.profile'), 'readonly MAR_PROTECTED_VALUE\n');
      await host.extensionPorts.environment!.set(
        { key: 'MAR_PROTECTED_VALUE', value: 'session' },
        operation
      );
      expect(await exec(host, 'printf "%s" "$MAR_PROTECTED_VALUE"')).toMatchObject({
        exitCode: 0,
        stdout: 'session'
      });
    });

    it('accepts an already-unset tombstone when startup marks its name readonly', async () => {
      const { home, host } = await fixture();
      await writeFile(join(home, '.profile'), 'readonly MAR_DELETED_VALUE\n');
      await host.extensionPorts.environment!.set({ key: 'MAR_DELETED_VALUE' }, operation);
      expect(await exec(host, 'printf "%s" "${MAR_DELETED_VALUE-missing}"')).toMatchObject({
        exitCode: 0,
        stdout: 'missing'
      });
    });

    it('fails before executing the command when startup removes a private restoration value', async () => {
      const { home, host } = await fixture();
      await writeFile(
        join(home, '.profile'),
        'for name in ${!__MAR_SHELL_@}; do unset "$name"; done\n'
      );
      await host.extensionPorts.environment!.set(
        { key: 'MAR_PROTECTED_VALUE', value: 'private-test-value' },
        operation
      );
      const result = await exec(host, 'printf should-not-run');
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Shell startup removed a protected environment value.');
      expect(result.stderr).not.toContain('private-test-value');
    });

    it('fails before executing the command when startup makes a protected value readonly', async () => {
      const { home, host } = await fixture();
      await writeFile(join(home, '.profile'), 'readonly MAR_PROTECTED_VALUE=profile\n');
      await host.extensionPorts.environment!.set(
        { key: 'MAR_PROTECTED_VALUE', value: 'session' },
        operation
      );
      const result = await exec(host, 'printf should-not-run');
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('readonly variable');
    });

    it('retains startup output and exit status without a silent non-login fallback', async () => {
      const { home, host } = await fixture();
      await writeFile(join(home, '.profile'), 'printf startup-error >&2\nexit 23\n');
      expect(await exec(host, 'printf should-not-run')).toMatchObject({
        exitCode: 23,
        stdout: '',
        stderr: 'startup-error'
      });
    });
  }
);
