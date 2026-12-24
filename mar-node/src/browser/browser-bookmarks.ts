import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BROWSER_CONTROL_MAX_BYTES, type BrowserBookmark } from '@myagentroam/protocol';
import type { BrowserSessionKey } from './browser-session-service.js';

/** One live browser fans out committed rows. Only the durable session key reaches SQLite. */
export class BrowserBookmarks {
  private readonly observers = new Set<(items: BrowserBookmark[]) => void>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly scope: BrowserSessionKey
  ) {}
  list(): BrowserBookmark[] {
    return this.db
      .prepare(
        'SELECT id,url,title FROM browser_bookmarks WHERE user_id=? AND browser_scope=? ORDER BY ordinal'
      )
      .all(this.scope.userId, this.scope.workspaceId) as BrowserBookmark[];
  }
  observe(send: (items: BrowserBookmark[]) => void) {
    send(this.list());
    this.observers.add(send);
    return () => this.observers.delete(send);
  }
  add(url: string, title: string) {
    const items = this.list();
    if (items.some((item) => item.url === url)) return;
    // The tab title may end halfway through a surrogate pair at its length limit.
    const label = title.replace(/\p{Surrogate}/gu, '').trim();
    const item = { id: randomUUID(), url, title: label || new URL(url).host.slice(0, 256) };
    items.push(item);
    // Never persist a list that cannot be delivered on the next attachment.
    if (Buffer.byteLength(JSON.stringify({ type: 'bookmarks', items })) > BROWSER_CONTROL_MAX_BYTES)
      throw new Error('BROWSER_BOOKMARK_LIMIT');
    this.db
      .prepare(
        'INSERT INTO browser_bookmarks(id,user_id,browser_scope,url,title) VALUES (?,?,?,?,?)'
      )
      .run(item.id, this.scope.userId, this.scope.workspaceId, item.url, item.title);
    for (const send of this.observers) send(items);
  }
  remove(id: string) {
    // Prepare the update before committing so a failed read cannot hide a successful delete.
    const remaining = this.list().filter((item) => item.id !== id);
    const result = this.db
      .prepare('DELETE FROM browser_bookmarks WHERE user_id=? AND browser_scope=? AND id=?')
      .run(this.scope.userId, this.scope.workspaceId, id);
    if (result.changes) for (const send of this.observers) send(remaining);
  }
}
