import { managedInstaller } from '../../src/service/supervisor-installation.js';
import { resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadVersion: vi.fn(),
  spawn: vi.fn(),
  terminate: vi.fn(),
  child: vi.fn(),
  readFile: vi.fn(),
  access: vi.fn(),
  mkdir: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  log: vi.fn(),
  finish: vi.fn(),
  update: vi.fn(),
  stop: vi.fn()
}));
vi.mock('../../src/rotating-log.js', () => ({ configureNodeLog: vi.fn() }));
vi.mock('../../src/service/supervisor-version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/service/supervisor-version.js')>()),
  loadSupervisorVersion: mocks.loadVersion
}));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../../src/process-tree.js', () => ({ terminateProcessTree: mocks.terminate }));
vi.mock('../../src/service/supervised-node-child.js', () => ({
  runSupervisedNodeChild: mocks.child
}));
vi.mock('../../src/service/node-upgrade-reporter.js', () => ({
  NodeUpgradeReporter: class {
    update = mocks.update;
    finish = mocks.finish;
    stop = mocks.stop;
  }
}));
vi.mock('node:fs/promises', () => ({
  readFile: mocks.readFile,
  access: mocks.access,
  mkdir: mocks.mkdir,
  rm: mocks.rm,
  writeFile: mocks.writeFile,
  rename: mocks.rename
}));
vi.mock('../../src/config.js', () => ({
  loadNodeConfig: async () => ({ nodeId: 'node-1', serverUrl: 'http://localhost' }),
  nodeDatabasePath: () => '/test/node.sqlite'
}));
vi.mock('../../src/service/node-upgrade-coordinator.js', () => ({
  nodeUpgradeRequestPath: () => '/test/upgrade-request.json'
}));
vi.mock('../../src/operational.js', () => ({
  nodeLog: mocks.log,
  platformCliInvocation: (_command: string, args: string[]) => ({ command: 'npm', args })
}));
import { superviseNode, runSupervisor } from '../../src/supervisor.js';

describe('Supervisor upgrade recovery', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadVersion.mockResolvedValue(runSupervisor);
    mocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('upgrade-request.json'))
        return JSON.stringify({ schemaVersion: 1, targetVersion: '1.2.3' });
      throw new Error('missing active entrypoint');
    });
    mocks.access.mockResolvedValue(undefined);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.rename.mockResolvedValue(undefined);
    mocks.terminate.mockResolvedValue(undefined);
    mocks.finish.mockResolvedValue(undefined);
    mocks.rm.mockImplementation(async (path: string) => {
      if (path.endsWith('upgrade-request.json')) throw new Error('request is locked');
    });
    mocks.spawn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { kill: () => void };
      child.kill = () => undefined;
      process.nextTick(() => child.emit('exit', 0));
      return child;
    });
    mocks.child
      .mockResolvedValueOnce({ code: 75, signalled: false })
      .mockResolvedValueOnce({ code: 0, signalled: false });
  });

  it.each([
    ['disconnect', false, 1],
    ['message', false, 0],
    ['message', true, 1]
  ] as const)('retains %s shutdown status when forced=%s', async (event, forced, expected) => {
    vi.stubEnv('MAR_QUICK_START_OWNER', '1');
    const oldExitCode = process.exitCode;
    try {
      mocks.child.mockReset();
      mocks.child.mockImplementation(async () => {
        if (event === 'disconnect') process.emit('disconnect');
        else process.emit('message', { type: 'node-quick-start-stop' }, undefined);
        return { code: 0, signalled: true, forced };
      });
      await superviseNode('/test/config.json', '/server/main.js');
      expect(process.exitCode).toBe(expected);
    } finally {
      process.exitCode = oldExitCode;
      vi.unstubAllEnvs();
    }
  });

  it.each([
    [true, '0.20.9', false],
    [true, '0.21.0', true],
    [false, '0.20.9', true]
  ] as const)(
    'uses the repaired bootstrap only for outdated private installations (private=%s, version=%s)',
    async (managed, version, follow) => {
      const entry = resolve(
        '/test/node-versions',
        version,
        'local-11111111-1111-4111-8111-111111111111',
        'node_modules/@myagentroam/node/dist/main.js'
      );
      mocks.readFile.mockResolvedValue(entry);
      mocks.child.mockReset().mockResolvedValue({ code: 0, signalled: false });
      const args = process.argv;
      try {
        if (managed) process.argv = [...args, '--private-runtime'];
        await superviseNode('/test/config.json', '/bootstrap/main.js');
        expect(mocks.child.mock.calls[0]?.[0]).toBe(follow ? entry : '/bootstrap/main.js');
      } finally {
        process.argv = args;
      }
    }
  );

  it('rejects an upgrade registry replaced before or after acknowledgement', async () => {
    const handoff = {
      attemptId: '11111111-1111-4111-8111-111111111111',
      targetVersion: '1.2.3',
      credential: 'x'.repeat(43),
      npmRegistry: 'https://approved.example/'
    };
    let registry = 'https://other.example/';
    mocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('upgrade-request.json'))
        return JSON.stringify({
          schemaVersion: 1,
          attemptId: handoff.attemptId,
          targetVersion: handoff.targetVersion,
          npmRegistry: registry
        });
      throw new Error('missing active entrypoint');
    });
    mocks.child
      .mockReset()
      .mockImplementationOnce(async (_entry, _config, accept, accepted) => {
        expect(await accept(handoff)).toBe(false);
        registry = handoff.npmRegistry;
        expect(await accept(handoff)).toBe(true);
        accepted(handoff);
        registry = 'https://other.example/';
        return { code: 75, signalled: false, handoff };
      })
      .mockResolvedValueOnce({ code: 0, signalled: false });
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        result: 'FAILED',
        failure: expect.objectContaining({ code: 'NODE_UPGRADE_REQUEST_INVALID' })
      })
    );
    expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
  });

  it('replaces inherited case variants only for npm upgrade processes', async () => {
    vi.stubEnv('NPM_CONFIG_REGISTRY', 'https://old.example/');
    vi.stubEnv('NPM_CONFIG_@MYAGENTROAM:REGISTRY', 'https://old.example/');
    try {
      mocks.readFile.mockImplementation(async (path: string) => {
        if (path.endsWith('upgrade-request.json'))
          return JSON.stringify({
            schemaVersion: 1,
            targetVersion: '1.2.3',
            npmRegistry: 'https://mirror.example/'
          });
        throw new Error('missing active entrypoint');
      });
      await superviseNode('/test/config.json', '/bootstrap/main.js');
      const env = mocks.spawn.mock.calls[0]![2].env;
      expect(env.npm_config_registry).toBe('https://mirror.example/');
      expect(env['npm_config_@myagentroam:registry']).toBe('https://mirror.example/');
      expect(env.NPM_CONFIG_REGISTRY).toBeUndefined();
      expect(env['NPM_CONFIG_@MYAGENTROAM:REGISTRY']).toBeUndefined();
      expect(process.env.NPM_CONFIG_REGISTRY).toBe('https://old.example/');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('upgrades from a repaired Windows bootstrap without resolving npm.cmd on PATH', async () => {
    const previous = resolve(
      '/test/node-versions/0.20.9/local-11111111-1111-4111-8111-111111111111/node_modules/@myagentroam/node/dist/main.js'
    );
    mocks.readFile.mockResolvedValueOnce(previous).mockResolvedValueOnce(
      JSON.stringify({
        schemaVersion: 1,
        targetVersion: '1.2.3',
        npmRegistry: 'https://mirror.example/mar/'
      })
    );
    const exe = 'C:\\Program Files\\MAR\\runtime\\node.exe';
    const cli = 'C:\\Program Files\\MAR\\runtime\\node_modules\\npm\\bin\\npm-cli.js';
    const original = Object.getOwnPropertyDescriptors(process);
    const path = process.env.PATH;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      Object.defineProperty(process, 'execPath', { value: exe });
      process.argv = [...process.argv, '--private-runtime'];
      await superviseNode('/test/config.json', '/bootstrap/main.js');
      expect(mocks.child.mock.calls[0]?.[0]).toBe('/bootstrap/main.js');
      expect(mocks.spawn).toHaveBeenCalledTimes(3);
      for (const [index, action] of ['install', 'rebuild'].entries()) {
        const [command, args, options] = mocks.spawn.mock.calls[index]!;
        expect(command).toBe(exe);
        expect(args.slice(0, 2)).toEqual([cli, action]);
        expect(options.env.npm_config_registry).toBe('https://mirror.example/mar/');
        expect(options.env['npm_config_@myagentroam:registry']).toBe('https://mirror.example/mar/');
        expect(options.env.PATH).toMatch(/^C:\\Program Files\\MAR\\runtime;/u);
      }
      expect(mocks.child.mock.calls[1]?.[0]).toContain('1.2.3');
      expect(process.env.PATH).toBe(path);
    } finally {
      Object.defineProperties(process, {
        platform: original.platform,
        execPath: original.execPath,
        argv: original.argv
      });
    }
  });

  it('keeps the bundled entrypoint and never installs an upgrade for Quick Start', async () => {
    vi.stubEnv('MAR_QUICK_START_OWNER', '1');
    const oldExitCode = process.exitCode;
    try {
      mocks.child.mockReset();
      mocks.child.mockImplementationOnce(async (entry, _config, accept) => {
        expect(entry).toBe('/server/node/main.js');
        expect(
          await accept({
            attemptId: '11111111-1111-4111-8111-111111111111',
            targetVersion: '1.2.3',
            credential: 'x'.repeat(43)
          })
        ).toBe(false);
        return { code: 75, signalled: false };
      });
      await superviseNode('/test/config.json', '/server/node/main.js');
      expect(process.exitCode).toBe(1);
      expect(mocks.readFile).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.writeFile).not.toHaveBeenCalled();
    } finally {
      process.exitCode = oldExitCode;
      vi.unstubAllEnvs();
    }
  });

  it.each(['resolve', 'reject', 'timeout'] as const)(
    'does not replace an installer before its process tree is reclaimed (%s)',
    async (outcome) => {
      vi.useFakeTimers();
      mocks.rm.mockResolvedValue(undefined);
      if (outcome !== 'resolve') {
        mocks.writeFile.mockRejectedValue(new Error('disk full'));
        mocks.rm.mockImplementation(async (path: string) => {
          if (path.endsWith('upgrade-request.json')) throw new Error('request is locked');
        });
      }
      let resolveReap!: () => void;
      let rejectReap!: (error: Error) => void;
      mocks.terminate.mockReturnValue(
        new Promise<void>((resolve, reject) => {
          resolveReap = resolve;
          rejectReap = reject;
        })
      );
      const child = new EventEmitter() as EventEmitter & { kill: () => void; unref: () => void };
      child.kill = vi.fn();
      child.unref = vi.fn();
      mocks.spawn.mockReturnValue(child);
      let settled = false;
      const running = superviseNode('/test/config.json', '/old/main.js').then(() => {
        settled = true;
      });
      for (let i = 0; i < 20 && mocks.spawn.mock.calls.length === 0; i++) await Promise.resolve();
      expect(mocks.spawn).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(mocks.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      child.emit('exit', null);
      await Promise.resolve();
      expect(settled).toBe(false);
      if (outcome === 'resolve') resolveReap();
      else if (outcome === 'reject') rejectReap(new Error('reclaim failed'));
      else await vi.advanceTimersByTimeAsync(10_000);
      // The isolated installer cannot switch the active entry. Only the source may run.
      if (outcome === 'resolve') await vi.advanceTimersByTimeAsync(1_000);
      await running;
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(mocks.child).toHaveBeenCalledTimes(2);
      expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
    }
  );

  it.each([false, true])(
    'starts the switched entrypoint when request cleanup fails (result write fails: %s)',
    async (resultWriteFails) => {
      if (resultWriteFails)
        mocks.rename.mockImplementation(async (_from: string, to: string) => {
          if (to.endsWith('upgrade-result.json')) throw new Error('result is locked');
        });
      await superviseNode('/test/config.json', '/old/main.js');
      expect(mocks.spawn).toHaveBeenCalledTimes(3);
      expect(mocks.spawn.mock.calls[2]?.[2].env.MAR_NODE_PREVIOUS_ENTRYPOINT).toBe('/old/main.js');
      expect(mocks.spawn.mock.calls[0]?.[2].env).toBe(process.env);
      expect(mocks.spawn.mock.calls[1]?.[2].env).toBe(process.env);
      expect(mocks.child.mock.calls[1]?.[0]).toEqual(
        expect.stringMatching(
          /^\/test\/node-versions\/1\.2\.3\/local-[0-9a-f-]+\/node_modules\/@myagentroam\/node\/dist\/main.js$/u
        )
      );
      expect(mocks.log).toHaveBeenCalledWith(
        'node.supervisor.upgrade-request-cleanup-failed',
        expect.any(Object)
      );
      expect(
        mocks.writeFile.mock.calls.some(([, value]) => String(value).includes('"state":"FAILED"'))
      ).toBe(false);
      expect(
        mocks.log.mock.calls.some(
          ([event]) => event === 'node.supervisor.upgrade-result-write-failed'
        )
      ).toBe(resultWriteFails);
    }
  );

  it.each([
    { resultWriteFails: true, cleanupFails: false },
    { resultWriteFails: false, cleanupFails: true },
    { resultWriteFails: true, cleanupFails: true }
  ])(
    'restarts the old entrypoint after an install failure despite $resultWriteFails result write / $cleanupFails cleanup failures',
    async ({ resultWriteFails, cleanupFails }) => {
      const attemptId = '11111111-1111-4111-8111-111111111111';
      const handoff = { attemptId, targetVersion: '1.2.3', credential: 'x'.repeat(43) };
      mocks.readFile.mockImplementation(async (path: string) => {
        if (path.endsWith('upgrade-request.json'))
          return JSON.stringify({ schemaVersion: 1, ...handoff });
        throw new Error('missing active entrypoint');
      });
      mocks.child.mockReset();
      mocks.child
        .mockImplementationOnce(async (_entry, _config, accept, accepted) => {
          expect(await accept(handoff)).toBe(true);
          accepted(handoff);
          return { code: 75, signalled: false, handoff };
        })
        .mockResolvedValueOnce({ code: 0, signalled: false });
      mocks.spawn.mockImplementation(() => {
        const child = new EventEmitter();
        process.nextTick(() => child.emit('exit', 1));
        return child;
      });
      if (resultWriteFails) mocks.writeFile.mockRejectedValue(new Error('disk full'));
      if (!cleanupFails) mocks.rm.mockResolvedValue(undefined);

      await superviseNode('/test/config.json', '/old/main.js');

      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(mocks.child).toHaveBeenCalledTimes(2);
      expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
      expect(mocks.finish).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptId,
          result: 'FAILED',
          operationEnded: true,
          failure: expect.objectContaining({ code: 'NODE_UPGRADE_INSTALL_FAILED' })
        })
      );
      expect(mocks.rename).not.toHaveBeenCalledWith(
        expect.any(String),
        '/test/node-active-entrypoint'
      );
      expect(
        mocks.log.mock.calls.some(
          ([event]) => event === 'node.supervisor.upgrade-result-write-failed'
        )
      ).toBe(resultWriteFails);
      expect(
        mocks.log.mock.calls.some(
          ([event]) => event === 'node.supervisor.upgrade-request-cleanup-failed'
        )
      ).toBe(cleanupFails);
    }
  );

  it('does not resume the source after the service stops during installation', async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    mocks.spawn.mockImplementation(() => {
      process.nextTick(() => {
        process.emit('SIGTERM');
        child.emit('exit', null);
      });
      return child;
    });
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.terminate).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.child).toHaveBeenCalledOnce();
    expect(mocks.loadVersion).not.toHaveBeenCalled();
  });

  it('does not rebuild when the installer exits after the wall-clock deadline', async () => {
    vi.useFakeTimers();
    mocks.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      process.nextTick(() => {
        vi.setSystemTime(Date.now() + 4 * 60 * 60_000);
        child.emit('exit', 0);
      });
      return child;
    });
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
    expect(JSON.parse(mocks.writeFile.mock.calls.at(-1)![1])).toMatchObject({
      errorCode: 'NODE_UPGRADE_INSTALL_TIMEOUT'
    });
  });

  it('recovers the source while a timed-out installer is still alive, without declaring completion', async () => {
    vi.useFakeTimers();
    const handoff = {
      targetVersion: '1.2.3',
      attemptId: '11111111-1111-4111-8111-111111111111',
      credential: 'x'.repeat(43)
    };
    mocks.readFile.mockImplementation(async (p: string) =>
      p.endsWith('upgrade-request.json')
        ? JSON.stringify({ schemaVersion: 1, ...handoff })
        : '/old/main.js'
    );
    mocks.child
      .mockReset()
      .mockImplementationOnce(async (_entry, _config, accept, accepted) => {
        expect(await accept(handoff)).toBe(true);
        accepted(handoff);
        return { code: 75, signalled: false, handoff };
      })
      .mockResolvedValueOnce({ code: 0, signalled: false });
    const child = Object.assign(new EventEmitter(), { pid: 12345, unref: vi.fn() });
    mocks.spawn.mockReturnValue(child);
    mocks.terminate.mockRejectedValue(new Error('reclaim failed'));
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const running = superviseNode('/test/config.json', '/old/main.js');
      await vi.advanceTimersByTimeAsync(20 * 60000);
      await running;
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
      expect(mocks.finish.mock.calls[0]?.[0]).not.toHaveProperty('operationEnded');
      expect(mocks.rm).not.toHaveBeenCalledWith(
        expect.stringContaining('node-versions'),
        expect.anything()
      );
      const result = JSON.parse(mocks.writeFile.mock.calls.at(-1)![1]);
      expect(result).toMatchObject({
        attemptId: handoff.attemptId,
        state: 'FAILED',
        pid: 12345,
        errorCode: 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED'
      });
      expect(result).not.toHaveProperty('credential');
      child.emit('exit', 0);
      expect(mocks.loadVersion).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it('records the live installer even when the requesting Server does not track attempts', async () => {
    const installer = Object.assign(new EventEmitter(), { pid: 4444 });
    mocks.spawn.mockImplementation(() => {
      process.nextTick(() => installer.emit('exit', 1));
      return installer;
    });
    await superviseNode('/test/config.json', '/old/main.js');
    const record = JSON.parse(mocks.writeFile.mock.calls[0]![1]);
    expect(record).toMatchObject({ state: 'INSTALLING', targetVersion: '1.2.3', pid: 4444 });
    expect(record).not.toHaveProperty('attemptId');
    expect(record.entrypoint).toBe(
      resolve(mocks.spawn.mock.calls[0]![1][2], 'node_modules/@myagentroam/node/dist/main.js')
    );
  });
  it('does not execute a leftover tracked request through the legacy exit code', async () => {
    mocks.readFile.mockImplementation(async (path: string) =>
      path.endsWith('upgrade-request.json')
        ? JSON.stringify({
            schemaVersion: 1,
            targetVersion: '1.2.3',
            attemptId: '11111111-1111-4111-8111-111111111111'
          })
        : '/old/main.js'
    );
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
  });
  it('does not commit an unloadable Supervisor or launch its Node', async () => {
    mocks.loadVersion.mockRejectedValueOnce(new Error('invalid candidate'));
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.child.mock.calls[1]?.[0]).toBe('/old/main.js');
    expect(mocks.rename).not.toHaveBeenCalledWith(
      expect.anything(),
      '/test/node-active-entrypoint'
    );
  });
  it('hands off once to the selected Supervisor and uses it again on service restart', async () => {
    const runtime = vi.fn().mockResolvedValue(undefined);
    mocks.loadVersion.mockResolvedValue(runtime);
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.child).toHaveBeenCalledTimes(1);
    expect(runtime).toHaveBeenCalledOnce();
    const active = mocks.loadVersion.mock.calls[0]![0];
    mocks.readFile.mockResolvedValue(active);
    await superviseNode('/test/config.json', '/old/main.js');
    expect(runtime).toHaveBeenCalledTimes(2);
    expect(mocks.child).toHaveBeenCalledTimes(1);
  });
  it('records a successful forced old-node reclamation', async () => {
    mocks.child.mockReset();
    mocks.child
      .mockResolvedValueOnce({ code: 75, signalled: false, forced: true })
      .mockResolvedValueOnce({ code: 0, signalled: false });
    await superviseNode('/test/config.json', '/old/main.js');
    expect(mocks.log).toHaveBeenCalledWith('node.supervisor.upgrade-old-node-reclaimed', {
      code: 'NODE_UPGRADE_EXIT_TIMEOUT_RECLAIMED'
    });
  });

  it('keeps the switched attempt on later children after a first startup failure', async () => {
    const attemptId = '11111111-1111-4111-8111-111111111111';
    const handoff = { attemptId, targetVersion: '1.2.3', credential: 'x'.repeat(43) };
    mocks.rm.mockResolvedValue(undefined);
    mocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('upgrade-request.json'))
        return JSON.stringify({ schemaVersion: 1, ...handoff });
      throw new Error('missing active entrypoint');
    });
    mocks.child.mockReset();
    mocks.child
      .mockImplementationOnce(async (_entry, _config, accept, accepted) => {
        expect(await accept(handoff)).toBe(true);
        accepted(handoff);
        return { code: 75, signalled: false, handoff };
      })
      .mockResolvedValueOnce({ code: 1, signalled: false })
      .mockResolvedValueOnce({ code: 0, signalled: false });
    vi.useFakeTimers();
    const running = superviseNode('/test/config.json', '/old/main.js');
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(mocks.finish).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId, result: 'FAILED' })
    );
    expect(mocks.child.mock.calls[1]?.[4]).toBe(attemptId);
    expect(mocks.child.mock.calls[2]?.[4]).toBe(attemptId);
  });
});

it('keeps the Desktop browser cache only when it belongs to the private runtime', () => {
  const command = 'C:\\ProgramData\\MAR\\node-v24-win-x64\\node.exe';
  const managed = 'C:\\ProgramData\\MAR\\browsers';
  const env = managedInstaller(command, { PLAYWRIGHT_BROWSERS_PATH: managed }).env;
  expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(managed);
  expect(env.PLAYWRIGHT_SKIP_BROWSER_GC).toBe('1');
  const other = managedInstaller(command, {
    PLAYWRIGHT_BROWSERS_PATH: 'C:\\Other',
    PLAYWRIGHT_SKIP_BROWSER_GC: '1'
  }).env;
  expect(other.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();
  expect(other.PLAYWRIGHT_SKIP_BROWSER_GC).toBeUndefined();
});

it('keeps the private npm CLI and cache scoped to upgrade installers', () => {
  const original = {
    Path: 'C:\\system',
    NODE_OPTIONS: '--inspect',
    npm_config_registry: 'http://untrusted.invalid'
  };
  const install = managedInstaller('C:\\MAR\\node-v24-win-x64\\node.exe', original);
  expect(install.command).toBe('C:\\MAR\\node-v24-win-x64\\node.exe');
  expect(install.cli).toBe('C:\\MAR\\node-v24-win-x64\\node_modules\\npm\\bin\\npm-cli.js');
  expect(install.env.PATH).toContain('C:\\MAR\\node-v24-win-x64;');
  expect(install.env).not.toHaveProperty('Path');
  expect(install.env).not.toHaveProperty('NODE_OPTIONS');
  expect(install.env).not.toHaveProperty('npm_config_registry');
  expect(original.Path).toBe('C:\\system');
});
