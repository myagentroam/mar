import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { LocalAgentHost } from '@myagentroam/agent/host';
import { createEnvelope } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { openBrowserCliScope } from '../../src/browser/browser-cli-scope.js';
import { BrowserUseControl } from '../../src/browser/browser-use-control.js';
import {
  conversationBrowserExtensions,
  createBrowserUseExtensions
} from '../../src/runner/mar-agent/browser-use-extensions.js';

const scope = { workspaceId: 'workspace', userId: 7 };

describe('Browser Use account authorization', () => {
  it('checks the current scope and accepts only its matching response', async () => {
    const send = vi.fn();
    const control = new BrowserUseControl(send);
    const signal = new AbortController().signal;
    await expect(control.allowed(scope, signal)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    control.setFeatures({ browserUse: { apiVersion: 1 } });
    const first = control.allowed(scope, signal);
    const second = control.allowed({ ...scope, userId: 8 }, signal);
    const one = send.mock.calls[0]![0];
    const two = send.mock.calls[1]![0];
    expect(one).toMatchObject({ type: 'browser.use.check', payload: scope });
    control.handle(createEnvelope('browser.use.result', { enabled: false }, { replyTo: two.id }));
    control.handle(createEnvelope('browser.use.result', { enabled: true }, { replyTo: one.id }));
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
  });

  it('fails closed on cancellation or a disconnected account authority', async () => {
    const control = new BrowserUseControl(vi.fn());
    control.setFeatures({ browserUse: { apiVersion: 1 } });
    const cancellation = new AbortController();
    const aborted = control.allowed(scope, cancellation.signal);
    cancellation.abort();
    await expect(aborted).resolves.toBe(false);
    const signal = new AbortController().signal;
    const disconnected = control.allowed(scope, signal);
    control.disconnect();
    await expect(disconnected).resolves.toBe(false);
    await expect(control.allowed(scope, signal)).resolves.toBe(false);
  });
});

it('guides Chat through its local CLI and shared SDK without Workspace paths', async () => {
  const extensions = conversationBrowserExtensions(vi.fn());
  expect(extensions.environment).toBeUndefined();
  expect(extensions.tools).toMatchObject([
    { name: 'mar_browser', allowedCallers: ['direct', 'programmatic'] }
  ]);
  const [skill] = extensions.skills!;
  expect(skill).toMatchObject({
    name: 'mar-browser-use',
    requiredTools: ['run_command', 'mar_browser']
  });
  const instructions = await skill!.load();
  expect(instructions).toContain('tools.mar_browser');
  expect(instructions).not.toContain('More → Browser');
  expect(instructions).toContain('playwright-cli open');
  expect(instructions).toContain('endpointFile');
  expect(instructions).toContain('chromium.connect');
  expect(instructions).toContain('separate filesystems');
  expect(instructions).toContain('pageIndex');
  expect(instructions).toContain('this execution');
  expect(JSON.stringify([extensions.tools, skill!.description, instructions])).not.toMatch(
    /MAR_PLAYWRIGHT|--mar-resource|this Workspace/i
  );
});

it('keeps one browser catalog entry and adds shared instructions only with a binding', async () => {
  const input = { runId: 'run', cliScope: 'a'.repeat(32), commandPath: undefined };
  const shared = createBrowserUseExtensions({ ...input, execute: vi.fn() });
  for (const extension of [createBrowserUseExtensions(input), conversationBrowserExtensions()]) {
    expect(extension.tools).toBeUndefined();
    expect(extension.skills).toMatchObject([
      {
        name: 'mar-browser-use',
        description: shared.skills![0]!.description,
        requiredTools: ['run_command']
      }
    ]);
    const body = await extension.skills![0]!.load();
    expect(body).toContain('playwright-cli open');
    expect(body).toContain('chromium.launch()');
    expect(body).not.toMatch(/mar_browser|endpointFile|--mar-resource|chromium.connect/);
  }
});

it('publishes a model-compatible shared tool for access and tab selection, not page commands', async () => {
  const execute = vi.fn().mockResolvedValue({ content: 'current page' });
  const commandPath = ['bundled-rg', 'node-cli', 'system-bin'].join(delimiter);
  const extensions = createBrowserUseExtensions({
    runId: 'execution-a',
    cliScope: 'a'.repeat(32),
    commandPath,
    execute
  });
  const [definition] = extensions.tools!;
  const [skill] = extensions.skills!;
  expect(skill!.description).toContain('even if they do not mention a browser');
  expect(await skill!.load()).toContain('MAR_PLAYWRIGHT_CLI');
  expect(await skill!.load()).toContain('--mar-resource=<resourceId> tab-list');
  expect(extensions.environment?.['PLAYWRIGHT_CLI_SESSION']).toBe('mar-execution-a');
  const hostPaths = extensions.environment!.PATH!.split(delimiter);
  const browserBin = hostPaths.pop();
  expect(browserBin).toMatch(/browser-bin$/u);
  expect(hostPaths.join(delimiter)).toBe(commandPath);
  expect(extensions.skills?.[0]).toMatchObject({
    name: 'mar-browser-use',
    requiredTools: ['run_command', 'mar_browser']
  });
  expect(definition).toMatchObject({
    name: 'mar_browser',
    allowedCallers: ['direct', 'programmatic'],
    inputSchema: { type: 'object', required: ['command'], additionalProperties: false }
  });
  const signal = new AbortController().signal;
  const context = {
    mode: 'run',
    sessionId: 'session-a',
    executionId: 'execution-a',
    signal
  } as const;
  const invoke = (command: unknown) =>
    extensions.executeTool!({ name: definition!.name, arguments: { command } }, context);
  await expect(invoke({ action: 'cdp', method: 'Browser.getVersion' })).rejects.toMatchObject({
    code: 'MAR_AGENT_TOOL_INPUT_INVALID'
  });
  expect(execute).not.toHaveBeenCalled();
  await expect(invoke({ action: 'describe' })).resolves.toEqual({ content: 'current page' });
  expect(execute).toHaveBeenCalledWith({ action: 'describe' }, signal);
  for (const action of ['acquire', 'release']) {
    await expect(invoke({ action })).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
  }
  execute.mockRejectedValueOnce(new Error('BROWSER_TAB_ENDED'));
  await expect(
    invoke({ action: 'select', tabId: 'c102fe42-e5ac-47ee-abf4-ed84ce4f3b83' })
  ).rejects.toMatchObject({ code: 'BROWSER_TAB_ENDED' });
});

it('exposes mar_browser and its skill through the execution Host only while bound', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-browser-host-'));
  const host = new LocalAgentHost({ homeDirectory: directory, workspace: directory });
  const execute = vi.fn().mockResolvedValue({ content: 'shared page' });
  const context = { sessionId: 'session-a', executionId: 'execution-a', claimExecutionScope: true };
  const binding = host.bindExecutionExtensions(
    createBrowserUseExtensions({
      runId: context.executionId,
      cliScope: 'b'.repeat(32),
      commandPath: undefined,
      execute
    })
  );
  try {
    const { skills, tools } = await host.listExecutionExtensions(context);
    expect(tools?.map(({ name }) => name)).toContain('mar_browser');
    expect(skills?.find(({ name }) => name === 'mar-browser-use')?.requiredTools).toEqual([
      'run_command',
      'mar_browser'
    ]);
    const signal = new AbortController().signal;
    await expect(
      host.executeTool(
        { name: 'mar_browser', arguments: { command: { action: 'describe' } } },
        { ...context, mode: 'run', signal }
      )
    ).resolves.toEqual({ content: 'shared page' });
    expect(execute).toHaveBeenCalledWith({ action: 'describe' }, signal);
    host.unbindExecutionMcp(binding);
    const next = await host.listExecutionExtensions({ ...context, executionId: 'execution-b' });
    expect(next.tools?.some(({ name }) => name === 'mar_browser') ?? false).toBe(false);
    expect(next.skills?.some(({ name }) => name === 'mar-browser-use') ?? false).toBe(false);
  } finally {
    host.unbindExecutionMcp(binding);
    await host.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== 'win32')(
  'keeps Node commands executable by name with Browser Use enabled',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-browser-command-path-'));
    const commandPath = [directory, '/usr/bin', '/bin'].join(delimiter);
    const host = new LocalAgentHost({
      homeDirectory: directory,
      workspace: directory,
      environment: { HOME: directory, PATH: commandPath, SHELL: '/bin/sh' }
    });
    const context = {
      sessionId: 'session-a',
      executionId: 'execution-a',
      claimExecutionScope: true,
      mode: 'run',
      signal: new AbortController().signal
    } as const;
    const binding = host.bindExecutionExtensions(
      createBrowserUseExtensions({
        runId: context.executionId,
        cliScope: 'c'.repeat(32),
        commandPath,
        execute: vi.fn()
      })
    );
    try {
      await writeFile(join(directory, 'marctl'), '#!/bin/sh\nprintf "fixture marctl\\n"\n', {
        mode: 0o755
      });
      await writeFile(join(directory, 'playwright-cli'), '#!/bin/sh\necho system-cli\n', {
        mode: 0o755
      });
      await host.listExecutionExtensions(context);
      // A same-name executable stays first, but the Skill selects the bound MAR entry point.
      await expect(
        host.executeTool(
          {
            name: 'run_command',
            arguments: {
              command: 'playwright-cli; "$MAR_PLAYWRIGHT_NODE" "$MAR_PLAYWRIGHT_CLI" --help',
              login: false,
              yieldMs: 5000
            }
          },
          context
        )
      ).resolves.toMatchObject({
        data: {
          exitCode: 1,
          stdout: 'system-cli\n',
          stderr: expect.stringContaining('requires an active MAR Run')
        }
      });
      await expect(
        host.executeTool(
          {
            name: 'run_command',
            arguments: { command: 'marctl --version', login: false, yieldMs: 5000 }
          },
          context
        )
      ).resolves.toMatchObject({ data: { exitCode: 0, stdout: 'fixture marctl\n' } });
    } finally {
      host.unbindExecutionMcp(binding);
      await host.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.runIf(process.platform !== 'win32')(
  'runs the bundled command and resolves Playwright without shared browser access',
  async () => {
    const cliScope = randomUUID().replaceAll('-', '');
    // Version and module resolution do not launch a browser.
    using executable = vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath);
    const binding = await openBrowserCliScope(cliScope);
    const cwd = await mkdtemp(join(tmpdir(), 'mar-pw-isolated-'));
    try {
      // Keep global CLIs and workspace dependencies out of this lookup.
      await symlink(process.execPath, join(cwd, 'node'));
      const extension = createBrowserUseExtensions({
        runId: 'isolated',
        cliScope,
        commandPath: cwd
      });
      expect(executable).toHaveBeenCalled();
      expect(extension.environment?.['PLAYWRIGHT_CLI_SESSION']).toBe('mar-isolated');
      expect(extension.tools).toBeUndefined();
      expect(extension.skills).toMatchObject([
        { name: 'mar-browser-use', requiredTools: ['run_command'] }
      ]);
      expect(extension.executeTool).toBeUndefined();
      const options = {
        cwd,
        env: { HOME: cwd, ...extension.environment },
        encoding: 'utf8' as const,
        timeout: 5000
      };
      expect((await readdir(extension.environment!['NODE_PATH']!)).sort()).toEqual([
        '.mar-playwright',
        'playwright'
      ]);
      const version = execFileSync(
        'node',
        ['-p', 'require("playwright/package.json").version'],
        options
      ).trim();
      expect(execFileSync('playwright-cli', ['--version'], options).trim()).toBe(
        'Version ' + version
      );
    } finally {
      await binding.close();
      await rm(cwd, { recursive: true, force: true });
    }
  }
);
