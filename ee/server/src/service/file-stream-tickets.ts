import { randomUUID } from 'node:crypto';
import type { UserNodeAuthorization } from '@myagentroam/server-core/node-access-contracts';
import type { NodeStreamAdmission } from '@myagentroam/server-core/node-relay-channel';
import { definiteNodeRejection } from '@myagentroam/server-core/node-request-error';

type TicketIdentity = { readonly nodeId: string; readonly user: UserNodeAuthorization };

/** Owns single-use file tickets and active revocation, not resource authorization or bytes. */
export class FileStreamTickets<Ticket extends TicketIdentity> {
  private readonly pending = new Map<string, { ticket: Ticket; timer: NodeJS.Timeout }>();
  private readonly active = new Map<Ticket, { scope: AbortController; prepared: boolean }>();
  private readonly directFiles = new Map<
    string,
    { user: UserNodeAuthorization; scope: AbortController }
  >();

  private closed = false;

  constructor(
    private readonly options: {
      kind(ticket: Ticket): string;
      allowed(ticket: Ticket): boolean | Promise<boolean>;
      prepare(ticket: Ticket, signal: AbortSignal): Promise<unknown>;
      finishAfterResourceRevocation?(ticket: Ticket): boolean;
      onEnd?(ticket: Ticket): NodeStreamAdmission['onEnd'];
    }
  ) {}

  async issue(ticket: Ticket): Promise<string> {
    if (!(await this.options.allowed(ticket))) throw new Error('RESOURCE_DENIED');
    if (this.closed) throw new Error('NODE_STREAM_UNAVAILABLE');
    if (this.pending.size >= 1024) throw new Error('NODE_STREAM_LIMIT');
    const id = randomUUID();
    const timer = setTimeout(() => this.pending.delete(id), 15_000);
    timer.unref();
    this.pending.set(id, { ticket, timer });
    return id;
  }

  async authorize(
    kind: string,
    id: string,
    nodeId: string,
    user: UserNodeAuthorization,
    signal: AbortSignal,
    prepare?: (ticket: Ticket, signal: AbortSignal) => Promise<unknown>
  ): Promise<(NodeStreamAdmission & { revoked: AbortSignal }) | { code: string } | undefined> {
    const entry = this.pending.get(id);
    if (entry === undefined || signal.aborted) return undefined;
    const { ticket, timer } = entry;
    if (
      ticket.nodeId !== nodeId ||
      ticket.user.userId !== user.userId ||
      ticket.user.sessionHash !== user.sessionHash ||
      kind !== this.options.kind(ticket)
    )
      return undefined;
    this.pending.delete(id);
    clearTimeout(timer);
    const scope = new AbortController();
    const entryState = { scope, prepared: false };
    this.active.set(ticket, entryState);
    const finish = () => {
      this.active.delete(ticket);
      signal.removeEventListener('abort', finish);
      scope.abort();
    };
    signal.addEventListener('abort', finish, { once: true });
    try {
      const result = await (prepare ?? this.options.prepare)(ticket, scope.signal);
      if (
        !scope.signal.aborted &&
        result !== null &&
        typeof result === 'object' &&
        'grant' in result &&
        typeof result.grant === 'string' &&
        /^[a-f0-9-]{36}$/u.test(result.grant)
      ) {
        entryState.prepared = true;
        const onEnd = this.options.onEnd?.(ticket);
        return { grant: result.grant, revoked: scope.signal, ...(onEnd && { onEnd }) };
      }
    } catch (error) {
      finish();
      const code = definiteNodeRejection(error);
      return {
        code:
          code !== undefined && /^[A-Z][A-Z0-9_]{0,95}$/u.test(code)
            ? code
            : 'NODE_STREAM_UNAVAILABLE'
      };
    }
    finish();
    return { code: 'NODE_STREAM_UNAVAILABLE' };
  }

  async openDirect(
    kind: string,
    ticket: string,
    nodeId: string,
    user: UserNodeAuthorization,
    prepare: (ticket: Ticket, signal: AbortSignal) => Promise<unknown>,
    {
      denied = 'RESOURCE_DENIED',
      revoked = 'RESOURCE_DENIED',
      lifetime
    }: { denied?: string; revoked?: string; lifetime?: AbortSignal } = {}
  ) {
    if (lifetime?.aborted) return { available: false as const };
    if (this.directFiles.size >= 1024 || this.directFiles.has(ticket))
      throw new Error('NODE_STREAM_LIMIT');
    const scope = new AbortController();
    this.directFiles.set(ticket, { user, scope });
    const end = () => scope.abort(lifetime);
    lifetime?.addEventListener('abort', end, { once: true });
    scope.signal.addEventListener(
      'abort',
      () => {
        this.directFiles.delete(ticket);
        lifetime?.removeEventListener('abort', end);
      },
      { once: true }
    );
    try {
      const admission = await this.authorize(
        kind,
        ticket,
        nodeId,
        user,
        scope.signal,
        (target, signal) => {
          // Observe revocation before awaiting the grant. The first cancellation wins.
          signal.addEventListener('abort', () => scope.abort(), { once: true });
          return prepare(target, signal);
        }
      );
      // No OPEN has been dispatched. Only loss of the bound carrier permits a new path.
      if (lifetime && scope.signal.reason === lifetime) return { available: false as const };
      if (admission === undefined) throw new Error(denied);
      if ('code' in admission) throw new Error(admission.code);
      if (admission.revoked.aborted) throw new Error(revoked);
      return { grant: admission.grant };
    } catch (error) {
      scope.abort();
      throw error;
    }
  }

  closeDirect(ticket: string, user: UserNodeAuthorization): void {
    const current = this.directFiles.get(ticket);
    if (current?.user.userId === user.userId && current.user.sessionHash === user.sessionHash)
      current.scope.abort();
  }

  async revalidate(matches: (ticket: Ticket) => boolean): Promise<void> {
    await Promise.all(
      [...this.active].map(async ([ticket, { scope, prepared }]) => {
        // An OPEN still awaiting Node authorization must not escape a concurrent revocation.
        if (!matches(ticket) || (prepared && this.options.finishAfterResourceRevocation?.(ticket)))
          return;
        if (
          !(await Promise.resolve()
            .then(() => this.options.allowed(ticket))
            .catch(() => false))
        )
          scope.abort();
      })
    );
  }

  revokeUser(userId: number): void {
    for (const [id, { ticket, timer }] of this.pending) {
      if (ticket.user.userId !== userId) continue;
      clearTimeout(timer);
      this.pending.delete(id);
    }
    for (const [ticket, { scope, prepared }] of this.active) {
      if (
        ticket.user.userId === userId &&
        !(prepared && this.options.finishAfterResourceRevocation?.(ticket))
      )
        scope.abort();
    }
  }

  close(): void {
    this.closed = true;
    for (const { scope } of this.directFiles.values()) scope.abort();
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    for (const { scope } of this.active.values()) scope.abort();
    this.active.clear();
  }
}
