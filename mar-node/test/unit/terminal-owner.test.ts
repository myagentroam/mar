import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import type { NodeDatabase } from '../../src/database.js';
import type { TerminalManager } from '../../src/terminal.js';
import { TerminalService } from '../../src/service/terminal-service.js';

describe('Terminal ownership', () => {
  it('opens workspace shells with large user environments and server bindings', () => {
    const manager = { onSummary: vi.fn(), open: vi.fn(() => ({ id: 'shell', state: 'RUNNING' })) };
    const open = new TerminalService(
      () => ({ getWorkspace: () => ({ path: '/workspace' }) }) as unknown as NodeDatabase,
      manager as unknown as TerminalManager
    ).operations()['terminal.open']!;
    const start = (values: Record<string, string>) =>
      open({
        workspaceId: 'workspace',
        __requestUserId: 7,
        secretEnvironment: {
          ...values,
          MAR_USERNAME: 'alice',
          MAR_CTL_CONTEXT_REQUIRED: '1',
          MAR_CTL_SERVER_URL: 'https://example.test',
          MAR_CTL_USER_TOKEN: 'test-only'
        }
      });
    const full = Object.fromEntries(Array.from({ length: 128 }, (_, i) => ['KEY_' + i, 'x']));
    const chunk = 'x'.repeat(16383);
    const bytes = { A: chunk, B: chunk, C: chunk, D: chunk };
    start(full);
    start(bytes);
    expect(manager.open).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({ KEY_127: 'x', MAR_USERNAME: 'alice' })
      })
    );
    start({ ...full, EXTRA: 'x' });
    start({ ...bytes, D: chunk + 'x' });
    expect(() => start({ 'BAD-NAME': 'x' })).toThrow('SECRET_ENVIRONMENT_INVALID');
    expect(manager.open).toHaveBeenCalledTimes(4);
  });
  it.each([
    {
      scope: 'Workspace',
      workspaceId: 'shared-workspace',
      secretEnvironment: { TEST_KEY: 'fixture' }
    },
    { scope: 'Node', workspaceId: undefined, secretEnvironment: {} }
  ])(
    'restricts ordinary $scope terminals to the creating account without a Git lease',
    async ({ workspaceId, secretEnvironment }) => {
      const terminal = { id: 'shell', state: 'RUNNING', workspaceId: workspaceId ?? null };
      const manager = {
        onSummary: vi.fn(),
        open: vi.fn(() => terminal),
        close: vi.fn(async () => ({ ...terminal, state: 'CLOSED' })),
        get: vi.fn(() => terminal)
      };
      const database = {
        getWorkspace: () => ({ path: '/workspace' }),
        listTerminalSessions: () => [terminal]
      };
      const service = new TerminalService(
        () => database as unknown as NodeDatabase,
        manager as unknown as TerminalManager
      );
      const operations = service.operations();
      const owner = { __requestUserId: 7, __workspaceWatchSessionHash: 'creation-login' };
      const other = { __requestUserId: 8, __workspaceWatchSessionHash: 'other-login' };
      const request = { terminalId: terminal.id, workspaceId };
      const open = operations['terminal.open']!;
      try {
        expect(open({ ...owner, workspaceId, secretEnvironment })).toEqual({ terminal });
        expect(manager.open).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            workspaceId: terminal.workspaceId,
            environment: { ...secretEnvironment, MAR_CTL_CONTEXT_REQUIRED: '1' }
          })
        );
        expect(operations['terminal.list']!(other)).toEqual({ terminals: [] });
        expect(operations['terminal.list']!(owner)).toEqual({ terminals: [terminal] });
        for (const readonly of [false, true]) {
          expect(() =>
            operations['terminal.attach.authorize']!({ ...request, ...other, readonly })
          ).toThrow('TERMINAL_OWNER_REQUIRED');
        }
        expect(() => operations['terminal.direct.preflight']!({ ...request, ...other })).toThrow(
          'TERMINAL_OWNER_REQUIRED'
        );
        await expect(operations['terminal.close']!({ ...request, ...other })).rejects.toThrow(
          'TERMINAL_OWNER_REQUIRED'
        );
        expect(manager.get).not.toHaveBeenCalled();
        expect(manager.close).not.toHaveBeenCalled();
        const reconnect = { ...owner, __workspaceWatchSessionHash: 'new-login' };
        expect(operations['terminal.attach.authorize']!({ ...request, ...reconnect })).toEqual({
          grant: expect.any(String)
        });
        expect(operations['terminal.direct.preflight']!({ ...request, ...reconnect })).toEqual({
          terminalId: terminal.id,
          workspaceId: terminal.workspaceId
        });
        await expect(operations['terminal.close']!({ ...request, ...reconnect })).resolves.toEqual({
          terminal: { ...terminal, state: 'CLOSED' }
        });
      } finally {
        service.streams.clear();
      }
    }
  );

  it('requires an authenticated creator before starting an ordinary terminal', () => {
    const manager = { onSummary: vi.fn(), open: vi.fn() };
    const service = new TerminalService(
      () => {
        throw new Error('Unexpected database access');
      },
      manager as unknown as TerminalManager
    );
    expect(() => service.operations()['terminal.open']!({})).toThrow('USER_AUTHORIZATION_REQUIRED');
    expect(manager.open).not.toHaveBeenCalled();
  });

  it('does not authorize a running Terminal without an owner', async () => {
    const terminal = { id: 'unbound', state: 'RUNNING', workspaceId: null };
    const manager = { onSummary: vi.fn(), get: vi.fn(() => terminal), close: vi.fn() };
    const database = { listTerminalSessions: () => [terminal] };
    const operations = new TerminalService(
      () => database as unknown as NodeDatabase,
      manager as unknown as TerminalManager
    ).operations();
    const requester = { __requestUserId: 7, terminalId: terminal.id };
    expect(operations['terminal.list']!(requester)).toEqual({ terminals: [] });
    expect(() => operations['terminal.attach.authorize']!(requester)).toThrow(
      'TERMINAL_OWNER_REQUIRED'
    );
    expect(() => operations['terminal.direct.preflight']!(requester)).toThrow(
      'TERMINAL_OWNER_REQUIRED'
    );
    await expect(operations['terminal.close']!(requester)).rejects.toThrow(
      'TERMINAL_OWNER_REQUIRED'
    );
    expect(manager.close).not.toHaveBeenCalled();
  });

  it('releases ownership and stops returning summaries after a Terminal ends', async () => {
    const terminal = { id: 'shell', state: 'RUNNING', workspaceId: null };
    const manager = {
      onSummary: vi.fn<(listener: (summary: typeof terminal) => void) => void>(),
      open: vi.fn(() => terminal),
      get: vi.fn(() => terminal),
      close: vi.fn()
    };
    const database = { listTerminalSessions: () => [terminal] };
    const release = vi.fn();
    const operations = new TerminalService(
      () => database as unknown as NodeDatabase,
      manager as unknown as TerminalManager,
      () => release
    ).operations();
    const owner = { __requestUserId: 7, terminalId: terminal.id };
    operations['terminal.open']!({ __requestUserId: owner.__requestUserId });
    terminal.state = 'EXITED';
    manager.onSummary.mock.calls[0]![0](terminal);
    expect(release).toHaveBeenCalledOnce();
    const other = { ...owner, __requestUserId: 8 };
    await expect(operations['terminal.close']!(other)).rejects.toThrow('TERMINAL_CLOSED');
    await expect(operations['terminal.close']!(owner)).rejects.toThrow('TERMINAL_CLOSED');
    expect(manager.close).not.toHaveBeenCalled();
  });

  it('binds Computer Use to the creating account, not to a login', async () => {
    const terminal = { id: 'desktop', state: 'RUNNING', workspaceId: null };
    const manager = {
      onSummary: vi.fn(),
      openComputer: vi.fn(() => terminal),
      get: vi.fn(() => terminal),
      close: vi.fn(async () => ({ ...terminal, state: 'CLOSED' }))
    };
    const service = new TerminalService(
      () => ({ listTerminalSessions: () => [] }) as unknown as NodeDatabase,
      manager as unknown as TerminalManager
    );
    const open = vi.fn();
    const creator = { __requestUserId: 7 };
    const request = {
      ...creator,
      terminalId: terminal.id,
      __workspaceWatchSessionHash: 'another-login'
    };
    const operations = service.operations();
    try {
      expect(() => service.openComputer({}, open)).toThrow('USER_AUTHORIZATION_REQUIRED');
      expect(manager.openComputer).not.toHaveBeenCalled();
      // A v2 Node cannot serve a client that does not declare v2; a legacy
      // client would otherwise attach and misread the new frame contract.
      expect(() => service.openComputer(creator, open)).toThrow(
        'COMPUTER_USE_API_VERSION_UNSUPPORTED'
      );
      expect(() => service.openComputer({ ...creator, apiVersion: 1 }, open)).toThrow(
        'COMPUTER_USE_API_VERSION_UNSUPPORTED'
      );
      expect(manager.openComputer).not.toHaveBeenCalled();
      expect(service.openComputer({ ...creator, apiVersion: 2 }, open)).toEqual({
        terminal,
        apiVersion: 2
      });
      expect(operations['terminal.list']!(creator)).toEqual({ terminals: [] });
      const other = { ...request, __requestUserId: 8 };
      expect(() => operations['computer.use.attach']!(other)).toThrow('TERMINAL_OWNER_REQUIRED');
      expect(() => operations['terminal.direct.preflight']!({ ...other, computer: true })).toThrow(
        'TERMINAL_OWNER_REQUIRED'
      );
      await expect(operations['terminal.close']!(other)).rejects.toThrow('TERMINAL_OWNER_REQUIRED');
      expect(manager.close).not.toHaveBeenCalled();
      expect(() => operations['terminal.attach.authorize']!(request)).toThrow(
        'TERMINAL_ATTACH_INVALID'
      );
      expect(() => operations['terminal.direct.preflight']!(request)).toThrow(
        'TERMINAL_ATTACH_INVALID'
      );
      expect(() => operations['computer.use.attach']!({ ...request, readonly: true })).toThrow(
        'TERMINAL_ATTACH_INVALID'
      );
      expect(() => operations['computer.use.attach']!({ ...request, afterSequence: 1 })).toThrow(
        'TERMINAL_ATTACH_INVALID'
      );
      expect(operations['computer.use.attach']!(request)).toEqual({ grant: expect.any(String) });
      expect(operations['terminal.direct.preflight']!({ ...request, computer: true })).toEqual({
        terminalId: terminal.id,
        workspaceId: null
      });
      await expect(operations['terminal.close']!(request)).resolves.toEqual({
        terminal: { ...terminal, state: 'CLOSED' }
      });
    } finally {
      service.streams.clear();
    }
  });

  it('uses the same ownership denial for Git and command terminals', async () => {
    const terminal = { id: 'personal', state: 'RUNNING' };
    const command = { id: 'command', state: 'RUNNING' };
    const manager = {
      onSummary: vi.fn(),
      open: vi.fn(() => terminal),
      openCommand: vi.fn(() => command),
      close: vi.fn(async () => terminal),
      get: vi.fn(() => terminal)
    };
    const terminals = [terminal, command];
    const database = { listTerminalSessions: () => terminals };
    const operations = new TerminalService(
      () => database as unknown as NodeDatabase,
      manager as unknown as TerminalManager,
      () => () => undefined
    ).operations();
    operations['terminal.open']!({
      __requestUserId: 7,
      secretEnvironment: { MAR_GIT_TOKEN: 'test-capability' }
    });
    expect(operations['terminal.list']!(undefined)).toEqual({ terminals: [] });
    expect(operations['terminal.list']!({ __requestUserId: 8 })).toEqual({ terminals: [] });
    expect(operations['terminal.list']!({ __requestUserId: 7 })).toEqual({
      terminals: [terminal]
    });
    expect(() =>
      operations['terminal.attach.authorize']!({
        terminalId: terminal.id,
        __requestUserId: 8
      })
    ).toThrow('TERMINAL_OWNER_REQUIRED');
    await expect(
      operations['terminal.close']!({
        terminalId: terminal.id,
        __requestUserId: 8
      })
    ).rejects.toThrow('TERMINAL_OWNER_REQUIRED');
    expect(manager.get).not.toHaveBeenCalled();
    expect(manager.close).not.toHaveBeenCalled();
    operations['terminal.command.open']!({
      __requestUserId: 7,
      command: 'echo okay',
      secretEnvironment: {}
    });
    expect(manager.openCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: null,
        environment: { MAR_CTL_CONTEXT_REQUIRED: '1' }
      }),
      'echo okay'
    );
    expect(operations['terminal.list']!({ __requestUserId: 8 })).toEqual({ terminals: [] });
    expect(operations['terminal.list']!({ __requestUserId: 7 })).toEqual({ terminals });
    expect(() =>
      operations['terminal.attach.authorize']!({ terminalId: command.id, __requestUserId: 8 })
    ).toThrow('TERMINAL_OWNER_REQUIRED');
  });

  it('limits SCP attachments to the creating account', () => {
    const terminal = { id: 'copy', state: 'RUNNING', workspaceId: null };
    const manager = {
      onSummary: vi.fn(),
      openCopy: vi.fn(() => terminal),
      get: vi.fn(() => terminal)
    };
    const service = new TerminalService(
      () => ({ listTerminalSessions: () => [terminal] }) as unknown as NodeDatabase,
      manager as unknown as TerminalManager
    );
    const operations = service.operations();
    const copy = { path: resolve('copy-fixture'), mode: 'read' };
    const request = { terminalId: terminal.id, __requestUserId: 7 };
    try {
      expect(() => operations['terminal.copy.open']!({ copy })).toThrow(
        'USER_AUTHORIZATION_REQUIRED'
      );
      expect(manager.openCopy).not.toHaveBeenCalled();
      expect(operations['terminal.copy.open']!({ copy, __requestUserId: 7 })).toEqual({ terminal });
      expect(operations['terminal.list']!({ __requestUserId: 8 })).toEqual({ terminals: [] });
      expect(() =>
        operations['terminal.attach.authorize']!({ ...request, __requestUserId: 8 })
      ).toThrow('TERMINAL_OWNER_REQUIRED');
      expect(operations['terminal.attach.authorize']!(request)).toEqual({
        grant: expect.any(String)
      });
    } finally {
      service.streams.clear();
    }
  });
});
