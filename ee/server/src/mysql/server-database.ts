import { isDeepStrictEqual } from 'node:util';
import { CredentialDocumentStore } from '@myagentroam/server-core/credential-document-store';
import type { CredentialDocument } from '@myagentroam/server-core/credential-document';
import { codexConnectorReferences } from '@myagentroam/server-core/connector-credential-references';
import { deleteWorkspaceRegistration } from './workspace-deletion.js';
import {
  commitMysqlAudits,
  discardMysqlAudits,
  AsyncAuditWriter,
  deferMysqlAudit,
  safeAuditMetadata
} from '@myagentroam/server-core/audit';

import { scopedAuditEvent } from '../audit/audit-policy.js';
import { MysqlNodeIdentityStorage } from '@myagentroam/server-core/mysql-node-identity';
import {
  assertUserAutomationsSettled,
  removeResourceAutomations
} from '@myagentroam/server-core/automation-store';
import type {
  NodeUpgradeAttemptRecord,
  NodeUpgradeHistoryPage,
  StoredNodeUpgrade
} from '@myagentroam/server-core/node-upgrade-progress';
import { MysqlAuthenticationStorage } from '@myagentroam/server-core/mysql-authentication';
import {
  lockMysqlUsers,
  withMysqlTransaction
} from '@myagentroam/server-core/mysql-reference-store';
import {
  ManagementQueryError,
  managementOrder,
  managementPageQuery,
  managementSearchPattern,
  managementText,
  readManagementPage
} from '@myagentroam/server-core/management-pagination';
import { lockOrganizationReference } from '../rbac/organization-reference.js';
import { initializeRootIdentity } from './community-root.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  assertPasswordPolicy,
  assertResetPasswordPolicy,
  hashPassword
} from '@myagentroam/server-core/password';
import type { AuditEvent } from '@myagentroam/server-core/audit';
import type { CurrentUserSession } from '@myagentroam/server-core/session';
import type {
  PasswordLoginIdentity,
  UserSession,
  UserSessionSummary
} from '@myagentroam/server-core/auth-contracts';
import type { SharedConversationAuditInput } from '../audit/audit-contracts.js';
import type { ResourceOwnership } from '@myagentroam/protocol';

type ListedUser = {
  id: number;
  username: string;
  email: string | null;
  nickname: string | null;
  isAdmin: boolean;
  createdAt: number;
};

type ListedUserPage = {
  readonly users: readonly ListedUser[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly hasMore: boolean;
};

export class MysqlServerDatabase {
  private readonly auditWriter = new AsyncAuditWriter((code) => console.warn(code));

  dispatchAudit(task: () => Promise<void>): void {
    this.auditWriter.dispatch(task);
  }
  private readonly nodeIdentities: MysqlNodeIdentityStorage;
  private readonly authentication: MysqlAuthenticationStorage;
  constructor(
    readonly raw: Pool,
    private readonly now: () => number = Date.now,
    readonly auditRaw: Pool = raw,
    readonly usageReads: Pool = raw
  ) {
    this.nodeIdentities = new MysqlNodeIdentityStorage(raw, {
      now,
      lockOwnership: (connection, ownership) =>
        lockOrganizationReference(
          connection,
          ownership.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : null
        ),
      cleanupNodeResources: async (connection, nodeId) => {
        await connection.execute(
          `DELETE FROM resource_grants WHERE resource_type='TEMPLATE'
           AND template_id IN (SELECT id FROM conversation_templates WHERE source_node_id=?)`,
          [nodeId]
        );
        await connection.execute(
          `DELETE FROM resource_grants
           WHERE (resource_type='NODE' AND node_id=?)
              OR (resource_type='WORKSPACE' AND node_id=?)`,
          [nodeId, nodeId]
        );
      },
      audit: (connection, event) =>
        this.audit({
          ...event,
          ...(event.nodeId === undefined
            ? {}
            : {
                targetType: 'NODE',
                targetId: event.nodeId,
                metadata: event.metadata ?? JSON.stringify({ nodeId: event.nodeId })
              })
        })
    });
    this.authentication = new MysqlAuthenticationStorage(raw, {
      now,
      acceptsSession: () => true,
      auditPasswordChange: (_connection, input) => this.audit(input)
    });
  }

  async initialize(deliverInitialPassword?: (password: string) => Promise<void>): Promise<void> {
    const timestamp = this.now();
    await this.raw.execute(
      `INSERT INTO license_state
       (singleton_id,current_document,ever_activated,trusted_time_high_watermark,updated_at)
       VALUES (1,NULL,FALSE,?,?) ON DUPLICATE KEY UPDATE singleton_id=singleton_id`,
      [timestamp, timestamp]
    );
    await this.authentication.initializeAdmin(deliverInitialPassword);
    await withMysqlTransaction(this.raw, (connection) =>
      initializeRootIdentity(connection, timestamp)
    );
    await this.raw.execute(
      `INSERT INTO skill_sources
       (id,kind,scope,owner_organization_id,owner_user_id,name,locator,enabled,built_in,status,
        last_error_code,created_by_user_id,created_at,updated_at,owner_key)
       VALUES ('skills-sh','SKILLS_SH','ENTERPRISE',NULL,NULL,'skills.sh','skills.sh',TRUE,TRUE,
               'READY',NULL,1,?,?, 'ENTERPRISE::')
       ON DUPLICATE KEY UPDATE built_in=TRUE`,
      [timestamp, timestamp]
    );
    await this.authentication.reloadSessions();
  }

  async close(): Promise<void> {
    this.stopLoginSessionExpiration();
    const pools = [...new Set([this.auditRaw, this.usageReads, this.raw])];
    const errors: unknown[] = [];
    for (const pool of pools) {
      try {
        await pool.end();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Failed to close MySQL database pools', {
        cause: errors[0]
      });
    }
  }

  async getAdmin(): Promise<{ id: number; passwordHash: string; mustChangePassword: boolean }> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT id, password_hash, must_change_password FROM users WHERE is_fixed_admin=TRUE'
    );
    const row = rows[0];
    if (!row) throw new Error('ADMIN_NOT_INITIALIZED');
    return {
      id: Number(row['id']),
      passwordHash: String(row['password_hash']),
      mustChangePassword: Boolean(row['must_change_password'])
    };
  }

  async findUserForLogin(username: string): Promise<PasswordLoginIdentity | undefined> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      `SELECT id, username, password_hash, must_change_password, is_fixed_admin, role
       FROM users WHERE username=? AND enabled=TRUE
       AND (is_fixed_admin=TRUE OR EXISTS (
         SELECT 1 FROM license_state WHERE singleton_id=1 AND ever_activated=TRUE
       ))`,
      [username]
    );
    const row = rows[0];
    if (!row || typeof row['password_hash'] !== 'string') return undefined;
    return {
      id: Number(row['id']),
      username: String(row['username']),
      passwordHash: row['password_hash'],
      mustChangePassword: Boolean(row['must_change_password']),
      isAdmin: Boolean(row['is_fixed_admin']) || row['role'] === 'ADMIN'
    };
  }

  verifyUserPassword(userId: number, password: string): Promise<boolean> {
    return this.authentication.verifyUserPassword(userId, password);
  }

  async listUsers(): Promise<readonly ListedUser[]>;
  async listUsers(query: Record<string, unknown>): Promise<readonly ListedUser[] | ListedUserPage>;
  async listUsers(
    query: Record<string, unknown> = {}
  ): Promise<readonly ListedUser[] | ListedUserPage> {
    const pageQuery = managementPageQuery(query);
    const conditions: string[] = [];
    const params: unknown[] = [];
    const role = managementText(query, 'role');
    if (role !== undefined && role !== '') {
      if (role !== 'ADMIN' && role !== 'ORG_ADMIN' && role !== 'MEMBER')
        throw new ManagementQueryError();
      conditions.push('role=?');
      params.push(role);
    }
    const organizationId = managementText(query, 'organizationId');
    if (organizationId !== undefined && organizationId !== '') {
      if (!/^[1-9]\d*$/u.test(organizationId) || !Number.isSafeInteger(Number(organizationId)))
        throw new ManagementQueryError();
      conditions.push('organization_id=?');
      params.push(Number(organizationId));
    }
    const status = managementText(query, 'status');
    if (status !== undefined && status !== '') {
      if (status !== 'enabled' && status !== 'disabled') throw new ManagementQueryError();
      conditions.push('enabled=?');
      params.push(status === 'enabled');
    }
    const keyword = managementText(query, 'keyword');
    if (keyword !== undefined && keyword !== '') {
      const pattern = managementSearchPattern(keyword);
      conditions.push(
        "(username LIKE ? ESCAPE '!' OR email LIKE ? ESCAPE '!' OR nickname LIKE ? ESCAPE '!')"
      );
      params.push(pattern, pattern, pattern);
    }
    const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
    const order = managementOrder(
      query,
      {
        username: 'username',
        email: 'email',
        nickname: 'nickname',
        role: 'role',
        createdAt: 'created_at'
      },
      'created_at ASC'
    );
    const columns = 'SELECT id,username,email,nickname,role,is_fixed_admin,created_at';
    const rowsSql = `${columns} FROM users ${where} ORDER BY ${order}, id ASC`;
    const mapUser = (row: RowDataPacket): ListedUser => ({
      id: Number(row['id']),
      username: String(row['username']),
      email: row['email'] === null ? null : String(row['email']),
      nickname: row['nickname'] === null ? null : String(row['nickname']),
      isAdmin: Boolean(row['is_fixed_admin']) || row['role'] === 'ADMIN',
      createdAt: Number(row['created_at'])
    });
    if (pageQuery !== undefined) {
      const page = await readManagementPage(this.raw, pageQuery, {
        countSql: `SELECT COUNT(*) AS total FROM users ${where}`,
        rowsSql,
        params
      });
      return {
        users: page.rows.map(mapUser),
        page: page.page,
        pageSize: page.pageSize,
        total: page.total,
        hasMore: page.hasMore
      };
    }

    const [rows] = await this.raw.query<RowDataPacket[]>(rowsSql, params);
    return rows.map(mapUser);
  }

  async createUser(input: {
    readonly username: string;
    readonly email: string | null;
    readonly nickname: string | null;
    readonly password: string;
  }): Promise<number> {
    assertPasswordPolicy(input.password);
    const timestamp = this.now();
    const [result] = await this.raw.execute<ResultSetHeader>(
      `INSERT INTO users
       (username,email,nickname,password_hash,must_change_password,enabled,created_at,updated_at)
       VALUES (?,?,?,?,TRUE,TRUE,?,?)`,
      [
        input.username,
        input.email,
        input.nickname,
        hashPassword(input.password),
        timestamp,
        timestamp
      ]
    );
    return result.insertId;
  }

  suspendLoginSessions(connection: PoolConnection, userId: number) {
    return this.authentication.revokeUserLoginSessions(connection, userId);
  }
  invalidateLoginSessions(hashes: readonly string[]) {
    this.authentication.invalidateLoginSessions(hashes);
  }

  async resetUserPassword(
    userId: number,
    password: string,
    actorUserId?: number
  ): Promise<readonly string[]> {
    assertPasswordPolicy(password);
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE users SET password_hash=?,must_change_password=TRUE,updated_at=?
         WHERE id=? AND is_fixed_admin=FALSE`,
        [hashPassword(password), this.now(), userId]
      );
      if (result.affectedRows !== 1) throw new Error('USER_NOT_FOUND_OR_PROTECTED');
      const hashes = await this.authentication.revokeUserLoginSessions(connection, userId);
      await connection.commit();
      commitMysqlAudits(connection);
      this.authentication.invalidateLoginSessions(hashes);
      void this.audit({
        eventType: 'user_password_reset',
        ...(actorUserId === undefined ? {} : { actorUserId }),
        targetType: 'USER',
        targetId: String(userId)
      });
      return hashes;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async resetPassword(password: string, ipAddress?: string): Promise<void> {
    assertResetPasswordPolicy(password);
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const [adminRows] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM users WHERE is_fixed_admin=TRUE FOR UPDATE'
      );
      const adminId = Number(adminRows[0]?.['id']);
      if (!Number.isSafeInteger(adminId)) throw new Error('ADMIN_NOT_INITIALIZED');
      const timestamp = this.now();
      await connection.execute(
        `UPDATE users SET password_hash=?,must_change_password=TRUE,updated_at=? WHERE id=?`,
        [hashPassword(password), timestamp, adminId]
      );
      await connection.execute(
        'UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL',
        [timestamp, adminId]
      );
      await this.auditWithConnection(connection, {
        eventType: 'password_reset',
        actorUserId: adminId,
        ...(ipAddress === undefined ? {} : { ipAddress })
      });
      await connection.commit();
      commitMysqlAudits(connection);
      this.authentication.invalidateUserSessions(adminId);
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async deleteUser(
    userId: number,
    actorUserId?: number,
    confirmation?: unknown
  ): Promise<readonly string[] | undefined> {
    const nodeIds = await withMysqlTransaction(this.raw, async (connection) => {
      const [userRows] = await connection.execute<RowDataPacket[]>(
        'SELECT username,organization_id,is_fixed_admin,enabled FROM users WHERE id=? FOR UPDATE',
        [userId]
      );
      const user = Array.isArray(userRows) ? userRows[0] : undefined;
      if (user === undefined) return undefined;
      if (user['is_fixed_admin']) throw new Error('ADMIN_USER_PROTECTED');
      if (actorUserId !== undefined && actorUserId !== userId)
        await lockMysqlUsers(connection, [actorUserId]);

      if (user['enabled']) throw new Error('USER_SUSPENSION_REQUIRED');
      const store = new CredentialDocumentStore(this.raw, this.now);
      const document = await store.lockForUpdate(connection);
      await assertUserNotReferencedAsNonPersonalCreator(connection, userId);
      const [nodeRows] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM nodes WHERE owner_type='PERSONAL' AND owner_user_id=? FOR UPDATE",
        [userId]
      );
      const personalNodeIds = Array.isArray(nodeRows)
        ? nodeRows.map((row) => String(row['id']))
        : [];

      const personalResources = await lockPersonalResources(connection, userId);
      await assertPersonalSourcesAreNotUsedBySharedFavorites(
        connection,
        userId,
        personalResources.skillSourceIds
      );

      const impact = await this.deletionImpact(connection, userId, document);
      if (!impact || !isDeepStrictEqual(confirmation, impact))
        throw new Error('USER_DELETION_CHANGED');
      await deletePersonalModels(connection, personalResources.modelIds);
      await deletePersonalImageModels(connection, personalResources.imageModelIds);
      const retained = [];
      for (const credential of document.credentials) {
        if (
          credential.ownership.ownerType !== 'PERSONAL' ||
          credential.ownership.ownerUserId !== userId
        ) {
          retained.push(credential);
          continue;
        }
        const [models] = await connection.execute<RowDataPacket[]>(
          "SELECT id FROM mar_agent_models WHERE credential->>'$.type'='CREDENTIAL_REF' AND credential->>'$.credentialId'=? LIMIT 1 FOR SHARE",
          [credential.id]
        );
        if (models.length || (await codexConnectorReferences(connection, credential.id)).length)
          throw userInUseError('a shared credential binding');
      }
      if (retained.length !== document.credentials.length)
        await store.writeLocked(connection, { ...document, credentials: retained });
      await deletePersonalSkillResources(
        connection,
        personalResources.skillFavoriteIds,
        personalResources.skillSourceIds
      );
      await deletePersonalMcpResources(
        connection,
        personalResources.mcpCatalogEntryIds,
        personalResources.mcpSourceIds
      );

      await connection.execute(
        'UPDATE nodes SET registered_by_user_id=NULL WHERE registered_by_user_id=?',
        [userId]
      );
      await connection.execute(
        'DELETE FROM node_registration_tokens WHERE created_by_user_id=? OR owner_user_id=?',
        [userId, userId]
      );
      for (const nodeId of personalNodeIds)
        await this.nodeIdentities.deleteNodeWithConnection(connection, nodeId, actorUserId);

      await deleteRemainingPersonalWorkspaces(connection, userId, this.now);
      await removeResourceAutomations(connection, { ownerUserId: userId });
      await connection.execute(
        "DELETE FROM environment_secrets WHERE scope='PERSONAL' AND owner_user_id=?",
        [userId]
      );
      await connection.execute('DELETE FROM user_mar_agent_model_orders WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM user_mar_agent_image_model_orders WHERE user_id=?', [
        userId
      ]);
      await connection.execute('DELETE FROM user_quick_prompts WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM user_prompt_completion_preferences WHERE user_id=?', [
        userId
      ]);
      await connection.execute('DELETE FROM user_personal_instructions WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM user_git_configurations WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM web_push_clients WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM session_shares WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_retention WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_shares WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_bindings WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_deliveries WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_indexes WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_collections WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_records WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mini_app_users WHERE user_id=?', [userId]);
      await connection.execute(
        'DELETE f FROM mini_app_files f JOIN mini_app_snapshots s ON f.snapshot_id=s.id JOIN mini_apps a ON a.id=s.app_id WHERE a.owner_user_id=?',
        [userId]
      );
      await connection.execute(
        'DELETE s FROM mini_app_snapshots s JOIN mini_apps a ON a.id=s.app_id WHERE a.owner_user_id=?',
        [userId]
      );
      await connection.execute('DELETE FROM mini_apps WHERE owner_user_id=?', [userId]);
      await connection.execute('DELETE FROM temporary_secrets WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM user_sessions WHERE user_id=?', [userId]);
      for (const table of [
        'work_subscriptions',
        'conversation_create_intents',
        'conversation_directory',
        'personal_agents',
        'conversation_memory_terms',
        'conversation_memory_cues',
        'conversation_memory_sources',
        'conversation_memory'
      ])
        await connection.execute(`DELETE FROM ${table} WHERE user_id=?`, [userId]);
      await connection.execute('DELETE FROM conversation_projects WHERE owner_user_id=?', [userId]);
      await connection.execute('DELETE FROM model_usage_records WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM workbench_notifications WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM mail_deliveries WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM external_identities WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM network_proxies WHERE owner_user_id=?', [userId]);
      await connection.execute('DELETE FROM resource_grants WHERE target_user_id=?', [userId]);

      if (actorUserId !== undefined)
        await this.auditWithConnection(connection, {
          eventType: 'user_deleted_by_admin',
          actorUserId,
          targetType: 'USER',
          targetId: String(userId),
          organizationId: Number(user['organization_id']),
          targetName: String(user['username']),
          metadata: JSON.stringify({ name: String(user['username']) })
        });
      await connection.execute('DELETE FROM user_api_keys WHERE user_id=?', [userId]);
      await connection.execute('DELETE FROM users WHERE id=?', [userId]);
      return personalNodeIds;
    });
    if (nodeIds === undefined) return undefined;
    this.authentication.invalidateUserSessions(userId);
    return nodeIds;
  }

  async userDeletionSummary(userId: number) {
    return withMysqlTransaction(this.raw, async (db) => {
      const document = await new CredentialDocumentStore(this.raw, this.now).readWithConnection(db);
      const impact = await this.deletionImpact(db, userId, document);
      if (!impact) return undefined;
      // The preview uses a snapshot. Only the deletion transaction takes reference locks.
      await assertUserNotReferencedAsNonPersonalCreator(db, userId, false);
      await assertPersonalSourcesAreNotUsedBySharedFavorites(db, userId);
      if (impact.tasks > 0) await assertUserAutomationsSettled(db, userId);
      return impact;
    });
  }

  /** A confirmation compares observable destructive effects, not usage or token revisions. */
  private async deletionImpact(db: PoolConnection, userId: number, document: CredentialDocument) {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT u.id,u.username,u.enabled,u.access_invalid_before,u.organization_id,u.role,
      (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL) sessions,
      (SELECT COUNT(*) FROM external_identities e WHERE e.user_id=u.id) identities,
      (SELECT COUNT(*) FROM resource_grants g WHERE g.target_user_id=u.id) grants,
      (SELECT COUNT(*) FROM nodes n WHERE n.owner_user_id=u.id) nodes,
      (SELECT COUNT(*) FROM workspaces w WHERE w.owner_user_id=u.id) workspaces,
      (SELECT COUNT(*) FROM workspace_automations a WHERE a.owner_user_id=u.id) tasks,
      (SELECT COUNT(*) FROM mar_agent_models m WHERE m.owner_user_id=u.id) models,
      (SELECT COUNT(*) FROM mar_agent_image_models i WHERE i.owner_user_id=u.id) connectors,
      (SELECT COUNT(*) FROM environment_secrets s WHERE s.owner_user_id=u.id) secrets,
      (SELECT COUNT(*) FROM mini_apps a WHERE a.owner_user_id=u.id AND a.deleted_at IS NULL) apps,
      (SELECT COUNT(*) FROM conversation_directory d WHERE d.user_id=u.id) conversations,
      (SELECT COUNT(*) FROM conversation_projects p WHERE p.owner_user_id=u.id) projects,
      (SELECT COUNT(*) FROM network_proxies n WHERE n.owner_user_id=u.id) proxies,
      (SELECT COUNT(*) FROM work_subscriptions w WHERE w.user_id=u.id) subscriptions
      FROM users u WHERE u.id=? AND u.is_fixed_admin=FALSE`,
      [userId]
    );
    const r = rows[0];
    if (!r) return undefined;
    if (r['enabled']) throw new Error('USER_SUSPENSION_REQUIRED');
    return {
      userId,
      username: String(r['username']),
      suspension: Number(r['access_invalid_before']),
      organizationId: Number(r['organization_id']),
      role: String(r['role']),
      sessions: Number(r['sessions']),
      externalIdentities: Number(r['identities']),
      grants: Number(r['grants']),
      personalNodes: Number(r['nodes']),
      personalWorkspaces: Number(r['workspaces']),
      tasks: Number(r['tasks']),
      models: Number(r['models']),
      connectors: Number(r['connectors']),
      secrets: Number(r['secrets']),
      apps: Number(r['apps']),
      conversations: Number(r['conversations']),
      projects: Number(r['projects']),
      proxies: Number(r['proxies']),
      subscriptions: Number(r['subscriptions']),
      credentials: document.credentials.filter(
        (c) => c.ownership.ownerType === 'PERSONAL' && c.ownership.ownerUserId === userId
      ).length
    };
  }

  createUserSession(
    userId: number,
    metadata: { readonly startedAt: number; readonly ipAddress: string; readonly userAgent: string }
  ): Promise<UserSession> {
    return this.authentication.createUserSession(userId, metadata);
  }
  findCurrentUserSession(sessionId: string): CurrentUserSession | undefined {
    return this.authentication.findCurrentUserSession(sessionId);
  }
  isSessionHashActive(userId: number, sessionHash: string): boolean {
    return this.authentication.isSessionHashActive(userId, sessionHash);
  }
  renewLoginSession(sessionHash: string): Promise<boolean> {
    return this.authentication.renewLoginSession(sessionHash);
  }
  startLoginSessionExpiration(onExpired: (sessionHash: string) => void): void {
    this.authentication.startSessionExpiration(onExpired);
  }
  stopLoginSessionExpiration(): void {
    this.authentication.stopSessionExpiration();
  }
  userDisplayName(userId: number): Promise<string | undefined> {
    return this.authentication.userDisplayName(userId);
  }
  browserUseEnabled(userId: number): Promise<boolean> {
    return this.authentication.browserUseEnabled(userId);
  }
  setBrowserUseEnabled(userId: number, enabled: boolean): Promise<void> {
    return this.authentication.setBrowserUseEnabled(userId, enabled);
  }
  browserSettings(userId: number) {
    return this.authentication.browserSettings(userId);
  }
  setBrowserCacheCleanupDays(userId: number, days: number): Promise<void> {
    return this.authentication.setBrowserCacheCleanupDays(userId, days);
  }
  listActiveUserSessions(
    userId: number,
    currentSessionId: string
  ): Promise<readonly UserSessionSummary[]> {
    return this.authentication.listActiveUserSessions(userId, currentSessionId);
  }
  revokeSession(sessionId: string): Promise<void> {
    return this.authentication.revokeSession(sessionId);
  }
  revokeUserSessionByPublicId(userId: number, publicId: string): Promise<string | undefined> {
    return this.authentication.revokeUserSessionByPublicId(userId, publicId);
  }
  rotateCsrfToken(sessionId: string): Promise<string | undefined> {
    return this.authentication.rotateCsrfToken(sessionId);
  }
  changePassword(
    userId: number,
    password: string,
    eventType: 'password_changed' = 'password_changed',
    ipAddress?: string,
    startedAt?: number
  ): Promise<readonly string[]> {
    return this.authentication.changePassword(userId, password, eventType, ipAddress, startedAt);
  }

  createNodeRegistrationToken(
    userId: number,
    ttlMs = 10 * 60 * 1000,
    ownership: ResourceOwnership = { ownerType: 'PERSONAL', ownerUserId: userId },
    displayName: string | null = null,
    connection?: PoolConnection
  ) {
    return this.nodeIdentities.createNodeRegistrationToken(
      userId,
      ttlMs,
      ownership,
      displayName,
      connection
    );
  }
  recoverPersonalNodeRegistrationToken(token: string, userId: number, ttlMs: number) {
    return this.nodeIdentities.recoverPersonalNodeRegistrationToken(token, userId, ttlMs);
  }
  registerNode(token: string, input: { readonly metadata: string }, registeredAddress = 'unknown') {
    return this.nodeIdentities.registerNode(token, input, registeredAddress);
  }
  authenticateNode(nodeId: string, credential: string) {
    return this.nodeIdentities.authenticateNode(nodeId, credential);
  }
  updateNodeHeartbeat(nodeId: string, capabilities?: { readonly metadata: string }) {
    return this.nodeIdentities.updateNodeHeartbeat(nodeId, capabilities);
  }
  updateNodeUpgrade<T>(
    nodeId: string,
    update: (
      current: StoredNodeUpgrade | null,
      latestTargetAttempt?: NodeUpgradeAttemptRecord
    ) => {
      readonly next: StoredNodeUpgrade | null;
      readonly result: T;
      readonly history?: NodeUpgradeAttemptRecord;
    },
    options?: { readonly autoPauseTarget?: string }
  ): Promise<T> {
    return this.nodeIdentities.updateNodeUpgrade(nodeId, update, options);
  }
  listNodeUpgradeAttempts(nodeId: string, page: NodeUpgradeHistoryPage) {
    return this.nodeIdentities.listNodeUpgradeAttempts(nodeId, page);
  }
  getNode(nodeId: string) {
    return this.nodeIdentities.getNode(nodeId);
  }
  updateNodeIdleUpgradeEnabled(nodeId: string, enabled: boolean, actorUserId: number) {
    return this.nodeIdentities.updateNodeIdleUpgradeEnabled(nodeId, enabled, actorUserId);
  }
  listNodes() {
    return this.nodeIdentities.listNodes();
  }
  listNodesForUser(userId: number) {
    return this.nodeIdentities.listNodesForUser(userId);
  }

  updateNodeDisplayName(nodeId: string, displayName: string | null, actorUserId?: number) {
    return this.nodeIdentities.updateNodeDisplayName(nodeId, displayName, actorUserId);
  }
  renameLockedNode(
    connection: PoolConnection,
    before: RowDataPacket,
    displayName: string | null,
    actorUserId: number
  ) {
    return this.nodeIdentities.renameLockedNode(connection, before, displayName, actorUserId);
  }
  revokeNode(nodeId: string, actorUserId?: number) {
    return this.nodeIdentities.revokeNode(nodeId, actorUserId);
  }
  deleteNode(nodeId: string, actorUserId?: number) {
    return this.nodeIdentities.deleteNode(nodeId, actorUserId);
  }

  async audit(input: AuditEvent): Promise<void> {
    const event = {
      ...input,
      occurredAt: input.occurredAt ?? this.now(),
      metadata: safeAuditMetadata(input.metadata)
    };
    this.dispatchAudit(async () => {
      const scoped = await scopedAuditEvent(this.auditRaw, event);
      if (scoped) await this.persistAudit(scoped);
    });
  }

  async auditWithConnection(
    connection: Pick<PoolConnection, 'execute'>,
    input: AuditEvent
  ): Promise<void> {
    const event = {
      ...input,
      occurredAt: input.occurredAt ?? this.now(),
      metadata: safeAuditMetadata(input.metadata)
    };
    deferMysqlAudit(connection, () => {
      void this.audit(event);
    });
  }

  private async persistAudit(input: AuditEvent): Promise<void> {
    const connection = this.auditRaw;
    await connection.execute(
      `INSERT INTO audit_events
       (id,event_type,occurred_at,result,actor_user_id,actor_username,authentication_method,
        provider_id,actor_ip,request_id,operation_id,session_public_id,target_type,target_id,target_name,
        organization_id,node_id,workspace_id,agent_session_id,run_id,client_message_id,queue_item_id,input_mode,
        error_code,metadata)
       VALUES (?,?,?,?,?,COALESCE(?,(SELECT username FROM users WHERE id=?)),?,?,?,?,?,?,?,?,?,
        ?,?,?,?,?,?,?,?,?,CAST(? AS JSON))`,
      [
        randomUUID(),
        normalizeEventType(input.eventType),
        input.occurredAt ?? this.now(),
        input.result ?? 'SUCCESS',
        input.actorUserId ?? null,
        input.actorUsername ?? null,
        input.actorUserId ?? null,
        input.authenticationMethod ?? (input.actorUserId === undefined ? 'SYSTEM' : 'PASSWORD'),
        input.providerId ?? null,
        input.ipAddress ?? null,
        input.requestId ?? null,
        input.operationId ?? null,
        input.sessionPublicId ?? null,
        input.targetType ?? null,
        input.targetId ?? null,
        input.targetName ?? null,
        input.organizationId ?? null,
        input.nodeId ?? null,
        input.workspaceId ?? null,
        input.agentSessionId ?? null,
        input.runId ?? null,
        input.clientMessageId ?? null,
        input.queueItemId ?? null,
        input.inputMode ?? null,
        input.errorCode ?? null,
        safeAuditMetadata(input.metadata)
      ]
    );
  }

  async recordConversationAudit(input: SharedConversationAuditInput): Promise<void> {
    const connection = await this.auditRaw.getConnection();
    try {
      await connection.beginTransaction();
      const id = randomUUID();
      await connection.execute<ResultSetHeader>(
        `INSERT INTO audit_events
         (id,event_type,occurred_at,result,actor_user_id,actor_username,authentication_method,
          provider_id,actor_ip,request_id,operation_id,session_public_id,target_type,target_id,target_name,
          organization_id,node_id,workspace_id,agent_session_id,run_id,client_message_id,queue_item_id,input_mode,
          error_code,metadata,idempotency_key)
         VALUES (?,?,?,?,?,COALESCE(?,(SELECT username FROM users WHERE id=?)),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,
          CAST(? AS JSON),?)
         ON DUPLICATE KEY UPDATE id=id`,
        [
          id,
          normalizeEventType(input.eventType),
          input.occurredAt ?? this.now(),
          input.result ?? 'SUCCESS',
          input.actorUserId ?? null,
          input.actorUsername ?? null,
          input.actorUserId ?? null,
          input.authenticationMethod ?? (input.actorUserId === undefined ? 'SYSTEM' : 'PASSWORD'),
          input.providerId ?? null,
          input.ipAddress ?? null,
          input.requestId ?? null,
          input.operationId ?? null,
          input.sessionPublicId ?? null,
          input.targetType ?? null,
          input.targetId ?? null,
          input.targetName ?? null,
          input.organizationId,
          input.nodeId ?? null,
          input.workspaceId ?? null,
          input.agentSessionId ?? null,
          input.runId ?? null,
          input.clientMessageId ?? null,
          input.queueItemId ?? null,
          input.inputMode ?? null,
          input.errorCode ?? null,
          safeAuditMetadata(input.metadata),
          input.idempotencyKey
        ]
      );
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM audit_events WHERE idempotency_key=? FOR UPDATE',
        [input.idempotencyKey]
      );
      const auditEventId = String(rows[0]?.['id'] ?? '');
      if (auditEventId.length === 0) throw new Error('AUDIT_CONVERSATION_IDEMPOTENCY_FAILED');
      if (
        input.userMessage !== undefined &&
        (input.result ?? 'SUCCESS') === 'SUCCESS' &&
        input.errorCode === undefined &&
        (input.eventType === 'shared_conversation_input_accepted' ||
          input.eventType === 'shared_conversation_queue_updated')
      ) {
        await connection.execute(
          `INSERT INTO audit_conversation_payloads
           (audit_event_id,conversation_id,conversation_title,user_message,queue_item_id)
           VALUES (?,?,?,?,?)
           ON DUPLICATE KEY UPDATE audit_event_id=audit_event_id`,
          [
            auditEventId,
            input.conversationId ?? null,
            input.conversationTitle ?? input.targetName ?? input.targetId ?? 'Untitled session',
            input.userMessage,
            input.queueItemId ?? null
          ]
        );
      }
      await connection.commit();
      commitMysqlAudits(connection);
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}

async function assertUserNotReferencedAsNonPersonalCreator(
  connection: PoolConnection,
  userId: number,
  lock = true
): Promise<void> {
  const checks: readonly (readonly [string, string, readonly number[]])[] = [
    [
      'a shared Model',
      `SELECT id FROM mar_agent_models
       WHERE created_by=?
         AND (owner_type='ORGANIZATION' OR owner_user_id IS NULL OR owner_user_id<>?)
       LIMIT 1`,
      [userId, userId]
    ],
    [
      'a shared Image model',
      `SELECT id FROM mar_agent_image_models
       WHERE created_by=?
         AND (owner_type='ORGANIZATION' OR owner_user_id IS NULL OR owner_user_id<>?)
       LIMIT 1`,
      [userId, userId]
    ],
    [
      'a shared Skill source',
      `SELECT id FROM skill_sources
       WHERE created_by_user_id=?
         AND (scope<>'PERSONAL' OR owner_user_id IS NULL OR owner_user_id<>?)
       LIMIT 1`,
      [userId, userId]
    ],
    [
      'a shared Skill favorite',
      `SELECT id FROM skill_favorites
       WHERE created_by_user_id=?
         AND (scope<>'PERSONAL' OR owner_user_id IS NULL OR owner_user_id<>?)
       LIMIT 1`,
      [userId, userId]
    ],
    [
      'a conversation template as creator or updater',
      `SELECT id FROM conversation_templates
       WHERE created_by_user_id=? OR updated_by_user_id=?
       LIMIT 1`,
      [userId, userId]
    ],
    [
      'a published conversation template version',
      `SELECT id FROM conversation_template_versions
       WHERE published_by_user_id=?
       LIMIT 1`,
      [userId]
    ],
    [
      'a conversation template publish job as requester',
      `SELECT id FROM conversation_template_publish_jobs
       WHERE requested_by_user_id=?
       LIMIT 1`,
      [userId]
    ]
  ];
  for (const [reference, sql, params] of checks) {
    const [rows] = await connection.execute<RowDataPacket[]>(lock ? sql + ' FOR SHARE' : sql, [
      ...params
    ]);
    if (Array.isArray(rows) && rows.length > 0) throw userInUseError(reference);
  }
}

async function lockPersonalResources(
  connection: PoolConnection,
  userId: number
): Promise<PersonalResourceIds> {
  return {
    modelIds: await lockedIds(
      connection,
      "SELECT id FROM mar_agent_models WHERE owner_type='PERSONAL' AND owner_user_id=? FOR UPDATE",
      userId
    ),
    imageModelIds: await lockedIds(
      connection,
      "SELECT id FROM mar_agent_image_models WHERE owner_type='PERSONAL' AND owner_user_id=? FOR UPDATE",
      userId
    ),
    skillFavoriteIds: await lockedIds(
      connection,
      "SELECT id FROM skill_favorites WHERE scope='PERSONAL' AND owner_user_id=? FOR UPDATE",
      userId
    ),
    skillSourceIds: await lockedIds(
      connection,
      "SELECT id FROM skill_sources WHERE scope='PERSONAL' AND owner_user_id=? FOR UPDATE",
      userId
    ),
    mcpCatalogEntryIds: await lockedIds(
      connection,
      "SELECT id FROM mcp_catalog_entries WHERE scope='PERSONAL' AND owner_user_id=? FOR UPDATE",
      userId
    ),
    mcpSourceIds: await lockedIds(
      connection,
      "SELECT id FROM mcp_sources WHERE scope='PERSONAL' AND owner_user_id=? FOR UPDATE",
      userId
    )
  };
}

async function lockedIds(
  connection: PoolConnection,
  sql: string,
  userId: number
): Promise<readonly string[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(sql, [userId]);
  return Array.isArray(rows) ? rows.map((row) => String(row['id'])) : [];
}

async function assertPersonalSourcesAreNotUsedBySharedFavorites(
  connection: PoolConnection,
  userId: number,
  lockedSources?: readonly string[]
): Promise<void> {
  if (lockedSources?.length === 0) return;
  const sources = lockedSources
    ? sqlPlaceholders(lockedSources)
    : "SELECT id FROM skill_sources WHERE scope='PERSONAL' AND owner_user_id=?";
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id FROM skill_favorites
     WHERE source_id IN (${sources})
       AND (owner_user_id IS NULL OR owner_user_id<>?)
     LIMIT 1${lockedSources ? ' FOR UPDATE' : ''}`,
    [...(lockedSources ?? [userId]), userId]
  );
  if (Array.isArray(rows) && rows.length > 0)
    throw userInUseError('a personal Skill source favorited by another user');
}

async function deletePersonalModels(
  connection: PoolConnection,
  modelIds: readonly string[]
): Promise<void> {
  if (modelIds.length === 0) return;
  const marks = sqlPlaceholders(modelIds);
  await connection.execute(
    `DELETE FROM resource_grants WHERE resource_type='MODEL' AND model_id IN (${marks})`,
    [...modelIds]
  );
  await connection.execute(`DELETE FROM user_mar_agent_model_orders WHERE model_id IN (${marks})`, [
    ...modelIds
  ]);
  await connection.execute(
    `DELETE FROM system_settings WHERE setting_key IN (${sqlPlaceholders(modelIds.flatMap(() => ['', '']))})`,
    modelIds.flatMap((id) => [
      `mar_agent_model_config:${id}`,
      `mar_agent_resource_input:model:${id}`
    ])
  );
  await connection.execute(`DELETE FROM mar_agent_models WHERE id IN (${marks})`, [...modelIds]);
}

async function deletePersonalImageModels(
  connection: PoolConnection,
  imageModelIds: readonly string[]
): Promise<void> {
  if (imageModelIds.length === 0) return;
  const marks = sqlPlaceholders(imageModelIds);
  await connection.execute(
    `DELETE FROM resource_grants WHERE resource_type='CONNECTOR' AND connector_id IN (${marks})`,
    [...imageModelIds]
  );
  await connection.execute(
    `DELETE FROM connector_workspace_overrides WHERE instance_id IN (${marks})`,
    [...imageModelIds]
  );
  await connection.execute(`DELETE FROM connector_node_overrides WHERE instance_id IN (${marks})`, [
    ...imageModelIds
  ]);
  await connection.execute(
    `DELETE FROM user_mar_agent_image_model_orders WHERE image_model_id IN (${marks})`,
    [...imageModelIds]
  );
  await connection.execute(`DELETE FROM connector_uploads WHERE instance_id IN (${marks})`, [
    ...imageModelIds
  ]);
  await connection.execute(`DELETE FROM mar_agent_image_models WHERE id IN (${marks})`, [
    ...imageModelIds
  ]);
}

async function deletePersonalSkillResources(
  connection: PoolConnection,
  favoriteIds: readonly string[],
  sourceIds: readonly string[]
): Promise<void> {
  if (favoriteIds.length > 0) {
    const marks = sqlPlaceholders(favoriteIds);
    await connection.execute(`DELETE FROM skill_versions WHERE favorite_id IN (${marks})`, [
      ...favoriteIds
    ]);
    await connection.execute(`DELETE FROM skill_favorites WHERE id IN (${marks})`, [
      ...favoriteIds
    ]);
  }
  if (sourceIds.length > 0) {
    const marks = sqlPlaceholders(sourceIds);
    await connection.execute(`DELETE FROM skill_sources WHERE id IN (${marks})`, [...sourceIds]);
  }
}

async function deletePersonalMcpResources(
  connection: PoolConnection,
  catalogEntryIds: readonly string[],
  sourceIds: readonly string[]
): Promise<void> {
  if (catalogEntryIds.length > 0) {
    const marks = sqlPlaceholders(catalogEntryIds);
    await connection.execute(`DELETE FROM mcp_catalog_entries WHERE id IN (${marks})`, [
      ...catalogEntryIds
    ]);
  }
  if (sourceIds.length > 0) {
    const marks = sqlPlaceholders(sourceIds);
    await connection.execute(`DELETE FROM mcp_sources WHERE id IN (${marks})`, [...sourceIds]);
  }
}

interface PersonalResourceIds {
  readonly modelIds: readonly string[];
  readonly imageModelIds: readonly string[];
  readonly skillFavoriteIds: readonly string[];
  readonly skillSourceIds: readonly string[];
  readonly mcpCatalogEntryIds: readonly string[];
  readonly mcpSourceIds: readonly string[];
}

function userInUseError(reference: string): Error & { readonly publicDetails: string } {
  return Object.assign(new Error('USER_IN_USE'), {
    publicDetails: `The user cannot be deleted because ${reference} is still in use or protected.`
  });
}

function sqlPlaceholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(',');
}

async function deleteRemainingPersonalWorkspaces(
  connection: PoolConnection,
  userId: number,
  now: () => number
): Promise<void> {
  const [workspaceRows] = await connection.execute<RowDataPacket[]>(
    "SELECT workspace_id,node_id FROM workspaces WHERE owner_type='PERSONAL' AND owner_user_id=? FOR UPDATE",
    [userId]
  );
  if (!Array.isArray(workspaceRows)) return;
  for (const row of workspaceRows) {
    const workspaceId = String(row['workspace_id']);
    const nodeId = String(row['node_id']);
    await deleteWorkspaceRegistration(connection, nodeId, workspaceId, now());
  }
}

function normalizeEventType(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/gu, '_')
    .slice(0, 80);
}
