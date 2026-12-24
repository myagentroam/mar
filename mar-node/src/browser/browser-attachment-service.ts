import {
  browserAttachmentMessageSchema,
  type BrowserAttachmentEvent,
  type BrowserAttachmentOpen,
  type BrowserAttachmentPrepare,
  type BrowserAttachmentRoute,
  type BrowserDownloadRequest,
  type BrowserUpload,
  type BrowserUploadStream
} from '@myagentroam/protocol';
import type { NodeStream } from '@myagentroam/protocol/node-stream';
import { BrowserAttachment } from './browser-attachment.js';
import type { BrowserSessionService } from './browser-session-service.js';
import type { BrowserTabs } from './browser-tabs.js';

export interface BrowserAttachmentChannel {
  sendAudio(tabId: string, data: Uint8Array<ArrayBuffer>): void;
  sendControl(event: BrowserAttachmentEvent): void;
  sendFrame(chunk: Uint8Array, signal: AbortSignal): Promise<void>;
  close(code: string): void;
}

type Entry = {
  grant: BrowserAttachmentPrepare;
  expiresAt: number;
  channel?: BrowserAttachmentChannel;
  attachment?: BrowserAttachment;
  opening?: Promise<void>;
  closing?: Promise<void>;
};

/** Owns Node-side leases and one-shot admission for both data paths. Accepts
 * preparation only from the authenticated Node control connection. Transport
 * adapters attest the route but do not grant access or manage the browser.
 */
export class BrowserAttachmentService {
  private readonly entries = new Map<string, Entry>();
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    private readonly options: {
      sessions: Pick<BrowserSessionService<BrowserTabs>, 'lookup' | 'pin'>;
      failed: (error: unknown) => void;
    }
  ) {
    this.timer = setInterval(() => {
      for (const [id, entry] of this.entries) {
        if (entry.expiresAt <= Date.now())
          void this.revoke(id, 'BROWSER_LEASE_EXPIRED').catch(options.failed);
      }
    }, 500);
    this.timer.unref();
  }

  prepare(grant: BrowserAttachmentPrepare): void {
    if (this.stopped || this.entries.has(grant.attachmentId) || grant.expiresAt <= Date.now()) {
      throw new Error('BROWSER_INVALID_PREPARATION');
    }
    if (this.options.sessions.lookup(grant) !== grant.browserId)
      throw new Error('BROWSER_SESSION_ENDED');
    this.entries.set(grant.attachmentId, { grant, expiresAt: grant.expiresAt });
  }

  async open(
    open: BrowserAttachmentOpen,
    route: BrowserAttachmentRoute,
    channel: BrowserAttachmentChannel
  ): Promise<void> {
    const entry = this.entries.get(open.attachmentId);
    if (
      !open.rfb ||
      !entry ||
      entry.opening ||
      entry.closing ||
      entry.expiresAt <= Date.now() ||
      entry.grant.ticket !== open.ticket ||
      !this.matchesRoute(entry.grant.route, route)
    ) {
      throw new Error('BROWSER_INVALID_GRANT');
    }
    entry.channel = channel;
    entry.opening = Promise.resolve().then(() => this.activate(entry, channel));
    try {
      await entry.opening;
    } catch (error) {
      await this.revoke(open.attachmentId, 'BROWSER_ATTACH_FAILED');
      throw error;
    }
  }

  receive(id: string, channel: BrowserAttachmentChannel, data: unknown): void {
    const entry = this.entries.get(id);
    if (!entry || entry.closing || entry.channel !== channel) return;
    if (entry.expiresAt <= Date.now()) {
      void this.revoke(id, 'BROWSER_LEASE_EXPIRED').catch(this.options.failed);
      return;
    }
    const message = browserAttachmentMessageSchema.safeParse(data);
    if (!entry.attachment || !message.success) {
      void this.revoke(id, 'BROWSER_INVALID_MESSAGE').catch(this.options.failed);
      return;
    }
    entry.attachment.receive(message.data);
  }

  renew(id: string, expiresAt: number): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.closing || entry.expiresAt <= Date.now() || expiresAt <= Date.now())
      return false;
    entry.expiresAt = Math.max(entry.expiresAt, expiresAt);
    return true;
  }

  upload(userId: number, request: BrowserUpload): Promise<void> {
    const attachment = this.fileAttachment(userId, request.attachmentId);
    return attachment
      ? attachment.upload(request)
      : Promise.reject(new Error('BROWSER_LEASE_ENDED'));
  }

  uploadStream(
    userId: number,
    request: BrowserUploadStream,
    stream: NodeStream,
    signal: AbortSignal
  ): Promise<void> {
    const attachment = this.fileAttachment(userId, request.attachmentId);
    return attachment
      ? attachment.uploadStream(request, stream, signal)
      : Promise.reject(new Error('BROWSER_LEASE_ENDED'));
  }

  download(userId: number, request: BrowserDownloadRequest): Promise<unknown> {
    const attachment = this.fileAttachment(userId, request.attachmentId);
    return attachment
      ? attachment.download(request)
      : Promise.reject(new Error('BROWSER_LEASE_ENDED'));
  }

  private fileAttachment(userId: number, id: string): BrowserAttachment | undefined {
    const entry = this.entries.get(id);
    if (entry?.grant.userId === userId && !entry.closing && entry.expiresAt > Date.now())
      return entry.attachment;
  }

  disconnected(id: string, channel: BrowserAttachmentChannel): Promise<void> {
    return this.entries.get(id)?.channel === channel
      ? this.revoke(id, 'BROWSER_DISCONNECTED')
      : Promise.resolve();
  }

  revoke(id: string, code: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return Promise.resolve();
    if (entry.closing) return entry.closing;
    const disposal = entry.attachment?.close();
    entry.closing = Promise.resolve().then(async () => {
      try {
        entry.channel?.close(code);
      } finally {
        try {
          if (disposal) await disposal;
          else {
            await entry.opening?.catch(() => undefined);
            await entry.attachment?.close();
          }
        } finally {
          this.entries.delete(id);
        }
      }
    });
    return entry.closing;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.disconnect('BROWSER_STOPPED');
  }

  disconnect(code: string): Promise<void> {
    return this.revokeAll([...this.entries.keys()], code);
  }

  async revokeBrowser(browserId: string): Promise<void> {
    const ids = [...this.entries]
      .filter(([, entry]) => entry.grant.browserId === browserId)
      .map(([id]) => id);
    await this.revokeAll(ids, 'BROWSER_SESSION_ENDED');
  }

  private async revokeAll(ids: string[], code: string): Promise<void> {
    const results = await Promise.allSettled(ids.map((id) => this.revoke(id, code)));
    for (const result of results)
      if (result.status === 'rejected') this.options.failed(result.reason);
  }

  private async activate(entry: Entry, channel: BrowserAttachmentChannel): Promise<void> {
    const grant = entry.grant;
    const prior = grant.replaces ? this.entries.get(grant.replaces) : undefined;
    if (prior) {
      if (
        prior === entry ||
        prior.grant.browserId !== grant.browserId ||
        prior.grant.userId !== grant.userId ||
        prior.grant.workspaceId !== grant.workspaceId ||
        prior.grant.sessionId !== grant.sessionId ||
        prior.grant.connectionId !== grant.connectionId
      )
        throw new Error('BROWSER_INVALID_GRANT');
      const closing = this.revoke(prior.grant.attachmentId, 'BROWSER_ATTACHMENT_REPLACED');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          closing,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('BROWSER_HANDOFF_TIMEOUT')), 3_000);
            timer.unref();
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (entry.closing || entry.expiresAt <= Date.now()) throw new Error('BROWSER_LEASE_EXPIRED');
    const borrow = this.options.sessions.pin(grant, grant.browserId);
    try {
      if (entry.closing || entry.expiresAt <= Date.now()) throw new Error('BROWSER_LEASE_EXPIRED');
      channel.sendControl({ type: 'ATTACHED', rfb: true });
      entry.attachment = new BrowserAttachment(borrow, {
        relay: grant.route.type === 'relay',
        sendFrame: (chunk, signal) => channel.sendFrame(chunk, signal),
        sendAudio: (tabId, data) => channel.sendAudio(tabId, data),
        sendControl: (event) => channel.sendControl(event),
        failed: (code) => void this.revoke(grant.attachmentId, code).catch(this.options.failed),
        deadlineMs: 5_000
      });
    } catch (error) {
      borrow.release();
      throw error;
    }
  }

  private matchesRoute(wanted: BrowserAttachmentRoute, actual: BrowserAttachmentRoute): boolean {
    return wanted.type === 'relay'
      ? actual.type === 'relay'
      : actual.type === 'ice' &&
          wanted.transportId === actual.transportId &&
          wanted.fingerprint === actual.fingerprint;
  }
}
