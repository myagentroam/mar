import type { ConversationCleanupCandidate } from '@myagentroam/protocol';
import { changeBinding, readBinding } from './personal-agent-store.js';
import type { PersonalAgentChange, PersonalAgentBinding } from '@myagentroam/protocol';
import { randomBytes, randomUUID } from 'node:crypto';
import type {
  ConversationPinMove,
  ConversationDirectoryChange,
  Conversation,
  ConversationDirectoryPage,
  ConversationDirectoryItem,
  ConversationLocation,
  ConversationProject,
  ConversationProjectPage
} from '@myagentroam/protocol';
import {
  conversationDirectoryMessageSchema,
  conversationProjectMessageSchema
} from '@myagentroam/protocol';
import type { Pool } from 'mysql2/promise';
import { ConversationChangeStore } from './conversation-change-store.js';
import { ConversationCreateStore } from './conversation-create-store.js';
import { ConversationEntryStore } from './conversation-entry-store.js';
import { moveDirectoryPin, pinBindings } from './conversation-pin-store.js';
import { ConversationProjectStore } from './conversation-project-store.js';
import type {
  SourceCleanup,
  ConversationDirectoryCursorKey,
  ConversationProjectCursorKey,
  ConversationDirectoryPatch,
  ConversationProjectPatch
} from './conversation-directory-store-common.js';

export type {
  ConversationDirectoryPatch,
  ConversationProjectPatch
} from './conversation-directory-store-common.js';

export const conversationDirectoryScopes = [
  'project',
  'ungrouped',
  'latest',
  'recent',
  'quick-open'
] as const;
export type ConversationDirectoryScope = (typeof conversationDirectoryScopes)[number];

export interface ConversationDirectoryInput {
  readonly limit: number;
  readonly cursor?: string | undefined;
  readonly query?: string | undefined;
  readonly scope?: ConversationDirectoryScope | undefined;
  readonly projectId?: string | undefined;
}

export interface ConversationProjectListInput {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface ConversationCreateIntentInput {
  readonly clientRequestId: string;
  readonly templateId: string;
  readonly projectId?: string | undefined;
}

export interface ConversationActor {
  readonly userId: number;
}

interface DirectoryCursorState {
  readonly kind: 'directory';
  readonly userId: number;
  readonly limit: number;
  readonly sortVersion: number;
  readonly query: string | undefined;
  readonly scope: ConversationDirectoryScope | 'all';
  readonly projectId: string | null;
  readonly after: ConversationDirectoryCursorKey;
  readonly expiresAt: number;
}

interface ProjectCursorState {
  readonly kind: 'projects';
  readonly userId: number;
  readonly limit: number;
  readonly sortVersion: number;
  readonly after: ConversationProjectCursorKey;
  readonly expiresAt: number;
}

type CursorState = DirectoryCursorState | ProjectCursorState;

const DIRECTORY_SORT_VERSION = 2;
const CURSOR_TTL_MS = 10 * 60 * 1000;
const MAX_CURSOR_COUNT = 2_048;
const DIRECTORY_SCAN_BATCH_SIZE = 100;

/**
 * Owns Server-persisted conversation organization and post-commit notifications.
 * It never contacts a Node; the authenticated Node ID is supplied by the caller.
 */
export class ConversationDirectoryService {
  private readonly projects: ConversationProjectStore;
  private readonly entries: ConversationEntryStore;
  private readonly creates: ConversationCreateStore;
  private readonly changes: ConversationChangeStore;
  private readonly cursors = new Map<string, CursorState>();

  constructor(
    private readonly pool: Pool,
    private readonly authorize: (
      userId: number,
      nodeId: string,
      templateId: string
    ) => Promise<boolean>,
    private readonly push: (userId: number, message: object) => void,
    private readonly now: () => number = Date.now,
    cleanup?: SourceCleanup,
    private readonly activity?: Pick<
      import('./conversation-activity-service.js').ConversationActivityService,
      'project' | 'forget'
    >
  ) {
    this.projects = new ConversationProjectStore(pool);
    this.entries = new ConversationEntryStore(pool, cleanup);
    this.creates = new ConversationCreateStore(pool);
    this.changes = new ConversationChangeStore(pool, cleanup);
  }

  private present(userId: number, item: Conversation): Conversation {
    return this.activity?.project(userId, item) ?? item;
  }

  async personalAgent({ userId }: ConversationActor): Promise<PersonalAgentBinding> {
    const { target, revision, autoHandle, autoRevision } = await readBinding(this.pool, userId);
    const item = target ? await this.readItem(userId, target.nodeId, target.conversationId) : null;
    return {
      revision,
      autoHandle,
      autoRevision,
      bound: !!target,
      item: item && (await this.isAuthorized(userId, item.nodeId, item.templateId)) ? item : null
    };
  }

  /** Snapshot the separately versioned preference for event delivery. */
  async autoTarget(
    userId: number,
    checkAccess = false
  ): Promise<
    { nodeId: string; conversationId: string; revision: number; autoRevision: number } | undefined
  > {
    const { target, revision, autoHandle, autoRevision } = await readBinding(this.pool, userId);
    if (!autoHandle || !target) return undefined;
    if (checkAccess) {
      const item = await this.readItem(userId, target.nodeId, target.conversationId);
      if (!item || !(await this.isAuthorized(userId, item.nodeId, item.templateId)))
        return undefined;
    }
    return { ...target, revision, autoRevision };
  }

  async setPersonalAgent(actor: ConversationActor, change: PersonalAgentChange) {
    const { target } = change;
    const templateId = target
      ? (await this.getLocation(actor, target.nodeId, target.conversationId)).conversation
          .templateId
      : undefined;
    const result = await changeBinding(this.pool, actor.userId, change, this.now(), templateId);
    if (result) {
      if (result.renamed) this.pushDirectory(result.renamed);
      this.notify(actor.userId, { type: 'conversation.personal-agent' });
    }
    return this.personalAgent(actor);
  }

  /** The authenticated Node supplies local candidates; only known, unprotected entries get a permit. */
  async allowedConversationCleanup(nodeId: string, candidates: ConversationCleanupCandidate[]) {
    if (!candidates.length) return [];
    const [rows] = await this.pool.query<import('mysql2/promise').RowDataPacket[]>(
      `SELECT d.conversation_id FROM conversation_directory d
       LEFT JOIN personal_agents p ON p.user_id=d.user_id AND p.node_id=d.node_id AND p.conversation_id=d.conversation_id
       WHERE d.node_id=? AND (d.user_id,d.conversation_id) IN (?) AND d.pinned_at IS NULL AND p.user_id IS NULL`,
      [nodeId, candidates.map(({ userId, conversationId }) => [userId, conversationId])]
    );
    return rows.map((row) => String(row.conversation_id));
  }

  async listProjects(
    actor: ConversationActor,
    input: ConversationProjectListInput
  ): Promise<ConversationProjectPage> {
    this.validateLimit(input.limit);
    this.expireCursors();
    const state =
      input.cursor === undefined
        ? undefined
        : this.requireProjectCursor(actor.userId, input.limit, input.cursor);
    const rows = await this.projects.listProjectsBatch(actor.userId, state?.after, input.limit + 1);
    const hasMore = rows.length > input.limit;
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last !== undefined
          ? this.saveCursor({
              kind: 'projects',
              userId: actor.userId,
              limit: input.limit,
              sortVersion: DIRECTORY_SORT_VERSION,
              after: projectCursorKey(last),
              expiresAt: this.now() + CURSOR_TTL_MS
            })
          : null
    };
  }

  async list(
    actor: ConversationActor,
    input: ConversationDirectoryInput
  ): Promise<ConversationDirectoryPage> {
    this.validateLimit(input.limit);
    if (
      (input.scope === 'quick-open' && !input.query) ||
      (input.scope === 'latest' && (input.limit !== 1 || input.cursor !== undefined)) ||
      (input.scope === 'project' && input.projectId === undefined) ||
      (input.scope !== 'project' && input.projectId !== undefined)
    )
      throw new Error('CONVERSATION_INPUT_INVALID');
    this.expireCursors();
    const scope = input.scope ?? 'all';
    const projectId = input.projectId ?? null;
    if (scope === 'project' && (await this.projects.getProject(actor.userId, projectId!)) === null)
      throw new Error('CONVERSATION_PROJECT_NOT_FOUND');
    const state =
      input.cursor === undefined
        ? undefined
        : this.requireDirectoryCursor(actor.userId, input, input.cursor);
    // Both activity views ignore pins. The SQL order and cursor key must agree.
    const orderScope =
      input.scope === 'latest' || input.scope === 'recent' ? 'activity' : input.scope;
    let scanAfter = state?.after;
    let lastReturned: ConversationDirectoryCursorKey | undefined;
    const items: ConversationDirectoryItem[] = [];
    const authorization = new Map<string, Promise<boolean>>();
    let hasMore = false;
    let exhausted = false;

    while (!hasMore && !exhausted) {
      const batch = await this.entries.listDirectoryBatch(
        actor.userId,
        {
          query: input.query,
          scope: orderScope,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId })
        },
        scanAfter,
        DIRECTORY_SCAN_BATCH_SIZE
      );
      if (batch.length === 0) break;
      for (const item of batch) {
        scanAfter = directoryCursorKey(item, orderScope === 'activity');
        const authKey = `${item.nodeId}\0${item.templateId}`;
        let allowed = authorization.get(authKey);
        if (allowed === undefined) {
          allowed = this.isAuthorized(actor.userId, item.nodeId, item.templateId);
          authorization.set(authKey, allowed);
        }
        if (!(await allowed)) continue;
        if (items.length === input.limit) {
          hasMore = true;
          break;
        }
        if (scope === 'latest')
          return { items: [this.present(actor.userId, item)], nextCursor: null };
        items.push(item);
        lastReturned = scanAfter;
      }
      if (!hasMore && batch.length < DIRECTORY_SCAN_BATCH_SIZE) exhausted = true;
    }

    // Hydrate labels only for authorized hits, without walking the user's project pages.
    const projects =
      input.query === undefined && scope !== 'recent'
        ? undefined
        : await this.projects.getProjects(actor.userId, [
            ...new Set(items.flatMap((item) => (item.projectId === null ? [] : [item.projectId])))
          ]);
    return {
      ...(projects === undefined ? {} : { projects }),
      items: items.map((item) => this.present(actor.userId, item)),
      nextCursor:
        hasMore && lastReturned !== undefined
          ? this.saveCursor({
              kind: 'directory',
              userId: actor.userId,
              limit: input.limit,
              sortVersion: DIRECTORY_SORT_VERSION,
              scope,
              query: input.query,
              projectId,
              after: lastReturned,
              expiresAt: this.now() + CURSOR_TTL_MS
            })
          : null
    };
  }

  async getLocation(
    actor: ConversationActor,
    nodeId: string,
    conversationId: string
  ): Promise<ConversationLocation> {
    const location = await this.entries.getDirectoryLocation(actor.userId, nodeId, conversationId);
    if (location === null) throw new Error('CONVERSATION_NOT_FOUND');
    await this.requireAuthorized(actor.userId, nodeId, location.conversation.templateId);
    return { ...location, conversation: this.present(actor.userId, location.conversation) };
  }

  /** Only existing owner-scoped entries can resume the Node's ordered change stream. */
  readBaseline(
    userId: number,
    { nodeId, conversationId }: { nodeId: string; conversationId: string }
  ) {
    return this.entries.readBaseline(userId, nodeId, conversationId);
  }

  /** Caller has already authorized the Watch snapshot; this read intentionally does not authorize again. */
  async readItem(
    userId: number,
    nodeId: string,
    conversationId: string
  ): Promise<Conversation | null> {
    const item = await this.entries.getDirectoryItem(userId, nodeId, conversationId);
    return item && this.present(userId, item);
  }

  async createProject(
    actor: ConversationActor,
    input: { readonly name: string }
  ): Promise<ConversationProject> {
    const project = await this.projects.createProject(actor.userId, {
      id: randomUUID(),
      name: input.name.trim(),
      createdAt: this.now()
    });
    this.pushProject(actor.userId, project.id, 'created');
    return project;
  }

  async updateProject(
    actor: ConversationActor,
    projectId: string,
    patch: ConversationProjectPatch
  ): Promise<ConversationProject> {
    const project = await this.projects.updateProject(
      actor.userId,
      projectId,
      patch.name === undefined ? patch : { ...patch, name: patch.name.trim() },
      this.now()
    );
    this.pushProject(actor.userId, project.id, 'updated');
    return project;
  }

  async movePin(actor: ConversationActor, move: ConversationPinMove) {
    const { userId } = actor;
    const bindings = new Map<string, string>();
    const authorized = new Set<string>();
    if (move.kind === 'conversation') {
      for (const { nodeId, id } of [move.source, move.target]) {
        const item = await this.entries.getDirectoryItem(userId, nodeId, id);
        if (!item) throw new Error('CONVERSATION_NOT_FOUND');
        const key = nodeId + '\0' + item.templateId;
        if (!authorized.has(key)) await this.requireAuthorized(userId, nodeId, item.templateId);
        authorized.add(key);
        bindings.set(nodeId + '\0' + id, item.templateId);
      }
      for (const { node_id, template_id } of await pinBindings(this.pool, userId, move.projectId)) {
        const key = node_id + '\0' + template_id;
        if (!authorized.has(key) && (await this.isAuthorized(userId, node_id, template_id)))
          authorized.add(key);
      }
    }
    const changed = await moveDirectoryPin(
      this.pool,
      userId,
      move,
      bindings,
      authorized,
      this.now()
    );
    if (move.kind === 'project') this.pushProject(userId, move.source, 'updated');
    for (const item of changed) {
      const { nodeId, id: conversationId, directoryVersion } = item;
      this.pushDirectory({ userId, nodeId, conversationId, directoryVersion, item });
    }
    return { ok: true };
  }

  async deleteProject(actor: ConversationActor, projectId: string): Promise<void> {
    await this.projects.deleteProject(actor.userId, projectId, this.now());
    this.pushProject(actor.userId, projectId, 'deleted');
  }

  async updateConversation(
    actor: ConversationActor,
    nodeId: string,
    conversationId: string,
    patch: ConversationDirectoryPatch
  ): Promise<Conversation> {
    const before = await this.entries.getDirectoryItem(actor.userId, nodeId, conversationId);
    if (before === null) throw new Error('CONVERSATION_NOT_FOUND');
    await this.requireAuthorized(actor.userId, nodeId, before.templateId);
    const result = await this.entries.updateConversation(
      actor.userId,
      nodeId,
      conversationId,
      patch,
      this.now(),
      before.templateId
    );
    if (result.item === null) throw new Error('CONVERSATION_NOT_FOUND');
    if (result.changed) this.pushDirectory(result);
    return this.present(actor.userId, result.item);
  }

  prepareCreate(
    actor: ConversationActor,
    nodeId: string,
    input: ConversationCreateIntentInput
  ): Promise<void> {
    // The HTTP create path already performed template admission; project ownership is checked transactionally here.
    return this.creates.prepareCreate(actor.userId, nodeId, input, this.now());
  }

  cancelCreate(actor: ConversationActor, nodeId: string, clientRequestId: string): Promise<void> {
    return this.creates.cancelCreate(actor.userId, nodeId, clientRequestId);
  }

  async applyNodeChange(
    authenticatedNodeId: string,
    change: ConversationDirectoryChange
  ): Promise<Conversation | null> {
    const result = await this.changes.applyNodeChange(authenticatedNodeId, change, this.now());
    if (result.changed && result.item !== null) {
      if (await this.isAuthorized(result.userId, authenticatedNodeId, result.item.templateId))
        this.pushDirectory(result);
      else this.pushDirectory({ ...result, item: null });
    } else if (result.changed) this.pushDirectory(result);
    return result.item && this.present(result.userId, result.item);
  }

  async removeConversation(
    actor: ConversationActor,
    nodeId: string,
    conversationId: string
  ): Promise<void> {
    // The HTTP delete path already completed its ownership preflight and Node confirmation.
    const result = await this.entries.removeConversation(actor.userId, nodeId, conversationId);
    if (result.changed) this.pushDirectory(result);
  }

  private async requireAuthorized(
    userId: number,
    nodeId: string,
    templateId: string
  ): Promise<void> {
    if (!(await this.isAuthorized(userId, nodeId, templateId)))
      throw new Error('CONVERSATION_NOT_AUTHORIZED');
  }

  private async isAuthorized(userId: number, nodeId: string, templateId: string): Promise<boolean> {
    try {
      return await this.authorize(userId, nodeId, templateId);
    } catch {
      return false;
    }
  }

  private pushDirectory(input: {
    readonly userId: number;
    readonly nodeId: string;
    readonly conversationId: string;
    readonly directoryVersion: number;
    readonly item: Conversation | null;
  }): void {
    if (!input.item) this.activity?.forget(input.userId, input.nodeId, input.conversationId);
    this.notify(
      input.userId,
      conversationDirectoryMessageSchema.parse({
        type: 'conversation.directory',
        nodeId: input.nodeId,
        conversationId: input.conversationId,
        directoryVersion: input.directoryVersion,
        item: input.item && this.present(input.userId, input.item)
      })
    );
  }

  private pushProject(
    userId: number,
    projectId: string,
    operation: 'created' | 'updated' | 'deleted'
  ): void {
    this.notify(
      userId,
      conversationProjectMessageSchema.parse({
        type: 'conversation.project',
        projectId,
        operation
      })
    );
  }

  private notify(userId: number, message: object): void {
    try {
      this.push(userId, message);
    } catch {
      // Persistence is authoritative; a later list refresh recovers transient push failures.
    }
  }

  private validateLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error('CONVERSATION_INPUT_INVALID');
  }

  private requireDirectoryCursor(
    userId: number,
    input: ConversationDirectoryInput,
    cursor: string
  ): DirectoryCursorState {
    const state = this.requireCursor(cursor);
    if (
      state.kind !== 'directory' ||
      state.userId !== userId ||
      state.limit !== input.limit ||
      state.sortVersion !== DIRECTORY_SORT_VERSION ||
      state.query !== input.query ||
      state.scope !== (input.scope ?? 'all') ||
      state.projectId !== (input.projectId ?? null)
    )
      throw new Error('CONVERSATION_INPUT_INVALID');
    return state;
  }

  private requireProjectCursor(userId: number, limit: number, cursor: string): ProjectCursorState {
    const state = this.requireCursor(cursor);
    if (
      state.kind !== 'projects' ||
      state.userId !== userId ||
      state.limit !== limit ||
      state.sortVersion !== DIRECTORY_SORT_VERSION
    )
      throw new Error('CONVERSATION_INPUT_INVALID');
    return state;
  }

  private requireCursor(cursor: string): CursorState {
    const state = this.cursors.get(cursor);
    if (state === undefined || state.expiresAt <= this.now()) {
      this.cursors.delete(cursor);
      throw new Error('CONVERSATION_INPUT_INVALID');
    }
    return state;
  }

  private saveCursor(state: CursorState): string {
    while (this.cursors.size >= MAX_CURSOR_COUNT)
      this.cursors.delete(this.cursors.keys().next().value as string);
    let token = randomBytes(32).toString('base64url');
    while (this.cursors.has(token)) token = randomBytes(32).toString('base64url');
    this.cursors.set(token, state);
    return token;
  }

  private expireCursors(): void {
    const now = this.now();
    for (const [token, state] of this.cursors)
      if (state.expiresAt <= now) this.cursors.delete(token);
  }
}

function projectCursorKey(project: ConversationProject): ConversationProjectCursorKey {
  return {
    pinned: project.pinnedAt !== null,
    sortAt: project.pinnedAt ?? project.createdAt,
    id: project.id
  };
}

function directoryCursorKey(
  item: ConversationDirectoryItem,
  byActivity: boolean
): ConversationDirectoryCursorKey {
  return {
    pinned: item.pinnedAt !== null,
    score: item.score,
    sortAt:
      byActivity || item.score !== undefined
        ? item.lastActivityAt
        : (item.pinnedAt ?? item.lastActivityAt),
    nodeId: item.nodeId,
    conversationId: item.id
  };
}
