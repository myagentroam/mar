import { describe, expect, it, vi } from 'vitest';
import type { ServerNotification } from '@myagentroam/protocol';
import { MailNotificationService } from '../../src/mail-notification-service.js';
import { MailTemplateService, mailTemplateContent } from '../../src/mail-template-service.js';

const notification: ServerNotification = {
  id: 'notification-1',
  kind: 'approval',
  title: 'Workspace: Session',
  message: 'Approval required: open it.',
  read: false,
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 2,
  target: {
    targetType: 'WORKSPACE_SESSION',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    sessionName: 'Session'
  }
};

function fixture() {
  type Account = {
    username: string;
    locale: 'en-US' | 'zh-CN';
    email: string;
    nickname: string | null;
  };
  const user: Account = {
    username: 'alice',
    locale: 'en-US',
    email: 'alice@example.test',
    nickname: null
  };
  const otherUser: Account = {
    username: 'bob',
    locale: 'zh-CN',
    email: 'bob@example.test',
    nickname: 'Bob'
  };
  const users = new Map<number, Account>([
    [7, user],
    [8, otherUser]
  ]);
  const ledger = new Map<
    string,
    { readonly userId: number; readonly runId: string; readonly nodeId: string; status: string }
  >();
  const state: { smtpConfigured: boolean; afterClaim?: () => void } = { smtpConfigured: true };
  const execute = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.includes('FROM users')) {
      const account = users.get(Number(args[0]));
      return [account === undefined ? [] : [account], []];
    }
    if (sql.includes('FROM workspaces')) return [[{ display_name: 'Workspace' }], []];
    if (sql.includes('FROM mail_templates')) {
      const id = String(args[0]);
      const locale = id === 'notification-zh-CN' ? 'zh-CN' : 'en-US';
      return [
        [
          {
            id,
            kind: 'NOTIFICATION',
            locale,
            ...mailTemplateContent(locale).notification,
            revision: 1,
            is_default: 1
          }
        ],
        []
      ];
    }
    if (sql.includes('COUNT(*)')) {
      const total = [...ledger.values()].filter(
        (entry) =>
          entry.userId === Number(args[0]) &&
          entry.runId === String(args[1]) &&
          entry.nodeId === String(args[2])
      ).length;
      return [[{ total }], []];
    }
    const key = String(args[0]);
    if (sql.startsWith('INSERT')) {
      if (ledger.has(key)) throw Object.assign(new Error('Duplicate'), { code: 'ER_DUP_ENTRY' });
      ledger.set(key, {
        userId: Number(args[2]),
        nodeId: String(args[3]),
        runId: String(args[4]),
        status: 'UNKNOWN'
      });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('UPDATE')) {
      const entry = ledger.get(key);
      if (entry) ledger.set(key, { ...entry, status: 'SENT' });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('DELETE')) return [{ affectedRows: Number(ledger.delete(key)) }, []];
    throw new Error('Unexpected test query');
  });
  const database = {
    raw: {
      execute,
      getConnection: async () => ({
        execute,
        beginTransaction: async () => {},
        commit: async () => state.afterClaim?.(),
        rollback: async () => {},
        release: () => {}
      })
    }
  };
  const transport = vi.fn(async (_mail: unknown) => undefined);
  const smtp = {
    send: async (mail: unknown, current?: () => Promise<boolean>) => {
      if (!state.smtpConfigured) throw new Error('MAIL_NOT_CONFIGURED');
      if (current !== undefined && !(await current())) throw new Error('MAIL_ACCESS_DENIED');
      await transport(mail);
    }
  };
  const templates = new MailTemplateService(database as never);
  const service = new MailNotificationService(
    database as never,
    smtp,
    templates,
    'https://console.example.test/console'
  );
  return {
    user,
    ledger,
    execute,
    transport,
    state,
    send: (notice = notification, current = async () => true) =>
      service.send(7, 'run-1', notice, current),
    sendAs: (userId: number, runId: string, notice: ServerNotification) =>
      service.send(userId, runId, notice, async () => true)
  };
}

describe('offline notification email', () => {
  it('renders the account language and scoped link; does not resend when the email changes', async () => {
    const f = fixture();
    await f.send();
    expect(f.transport).toHaveBeenCalledOnce();
    expect(f.transport).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'alice@example.test',
        subject: expect.stringContaining('Workspace: Session'),
        text: expect.stringContaining(
          'https://console.example.test/console?notification=notification-1&notificationAccount=alice'
        )
      })
    );
    f.user.email = 'updated@example.test';
    f.user.locale = 'zh-CN';
    await f.send();
    expect(f.transport).toHaveBeenCalledOnce();
    await f.send({ ...notification, id: 'new-id' });
    expect(f.transport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: 'updated@example.test',
        subject: expect.stringContaining('通知')
      })
    );
    const effectiveLedger = [...f.ledger.entries()];
    expect(effectiveLedger).toHaveLength(2);
    expect(effectiveLedger.map(([, { status }]) => status)).toEqual(['SENT', 'SENT']);
    const writes = f.execute.mock.calls.filter(([sql]) =>
      /^\s*(?:INSERT\s+INTO|UPDATE)\s+mail_deliveries\b/iu.test(sql)
    );
    expect(writes.some(([sql]) => /^\s*INSERT/iu.test(sql))).toBe(true);
    expect(writes.some(([sql]) => /^\s*UPDATE/iu.test(sql))).toBe(true);
    const persisted = JSON.stringify(writes);
    for (const privateValue of [
      'alice@example.test',
      'updated@example.test',
      notification.title,
      notification.message
    ])
      expect(persisted).not.toContain(privateValue);
  });

  it('does not send when the saved email is invalid or SMTP is not configured', async () => {
    const f = fixture();
    f.user.email = 'invalid';
    await expect(f.send()).rejects.toThrow('MAIL_RECIPIENT_NOT_CONFIGURED');
    f.user.email = 'alice@example.test';
    f.state.smtpConfigured = false;
    await expect(f.send()).rejects.toThrow('MAIL_NOT_CONFIGURED');
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.ledger.size).toBe(0);
  });

  it('checks eligibility before sending and never retries an uncertain transport outcome', async () => {
    const f = fixture();
    expect(await f.send(notification, async () => false)).toBe(false);
    expect(f.transport).not.toHaveBeenCalled();
    const next = { ...notification, id: 'second' };
    f.transport.mockRejectedValueOnce(new Error('MAIL_DELIVERY_UNCERTAIN'));
    await expect(f.send(next)).rejects.toThrow('MAIL_DELIVERY_UNCERTAIN');
    await f.send(next);
    expect(f.transport).toHaveBeenCalledOnce();
    expect([...f.ledger.values()].map(({ status }) => status)).toEqual(['UNKNOWN']);
  });

  it('skips transport and releases the claim if eligibility changes during its commit', async () => {
    const f = fixture();
    let eligible = true;
    f.state.afterClaim = () => {
      eligible = false;
    };
    expect(await f.send(notification, async () => eligible)).toBe(false);
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.ledger.size).toBe(0);
  });

  it('claims a notification once across concurrent jobs and rejects a changed recipient', async () => {
    const f = fixture();
    expect((await Promise.all([f.send(), f.send()])).sort()).toEqual([false, true]);
    expect(f.transport).toHaveBeenCalledOnce();
    await expect(
      f.send({ ...notification, id: 'new' }, async () => {
        f.user.email = 'other@example.test';
        return true;
      })
    ).rejects.toThrow('MAIL_RECIPIENT_CHANGED');
    expect(f.transport).toHaveBeenCalledOnce();
    expect([...f.ledger.values()].map(({ status }) => status)).toEqual(['SENT']);
  });

  it('bounds sends per account and run and uses the selected account recipient', async () => {
    const f = fixture();
    for (let index = 0; index < 50; index++) await f.send({ ...notification, id: `id-${index}` });
    await expect(f.send()).rejects.toThrow('MAIL_RATE_LIMITED');
    expect(f.transport).toHaveBeenCalledTimes(50);

    await expect(f.sendAs(7, 'run-2', { ...notification, id: 'next-run' })).resolves.toBe(true);
    expect(f.transport).toHaveBeenCalledTimes(51);
    await expect(f.sendAs(8, 'run-1', { ...notification, id: 'bob-notification' })).resolves.toBe(
      true
    );
    expect(f.transport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: 'bob@example.test',
        subject: expect.stringMatching(/通知.*Workspace: Session/u),
        text: expect.stringContaining('notificationAccount=bob')
      })
    );
    expect([...f.ledger.values()].filter((entry) => entry.userId === 8)).toHaveLength(1);
  });
});
