import '../../../ee/web/src/service/locale-preference-service.js';
import { defineAsyncComponent, defineComponent, h, nextTick, ref, shallowRef } from 'vue';
import { marUiLocaleKey } from '../../../packages/mar-ui/locale/index.js';
import en from '../../../packages/mar-ui/locale/en.js';
import zhCn from '../../../packages/mar-ui/locale/zh-cn.js';
import { apiErrorFromResponse } from '../../../packages/web-core/src/util/api-error.js';
import { createTooltipApp } from '../../../packages/web-core/test/e2e/tooltip-app.js';
import {
  i18n,
  localePreferenceService
} from '../../../packages/web-core/src/service/locale-preference-service.js';
import '../../../packages/web-core/src/styles.css';

const AuditManagementPage = defineAsyncComponent(
  () => import('../../../ee/web/src/view/settings/AuditManagementPage.vue')
);
const ConversationTemplateManagementPage = defineAsyncComponent(
  () => import('../../../ee/web/src/view/settings/ConversationTemplateManagementPage.vue')
);
const OAuthManagementPage = defineAsyncComponent(
  () => import('../../../ee/web/src/view/settings/OAuthManagementPage.vue')
);
const OrganizationManagementPage = defineAsyncComponent(
  () => import('../../../ee/web/src/view/settings/OrganizationManagementPage.vue')
);
const ResourceManagementPanel = defineAsyncComponent(
  () => import('../../../packages/web-core/src/view/settings/ResourceManagementPanel.vue')
);
const SecretManagementPage = defineAsyncComponent(
  () => import('../../../packages/web-core/src/view/settings/SecretManagementPage.vue')
);
const NodeDetailsDialogs = defineAsyncComponent(
  () => import('../../../packages/web-core/src/view/settings/NodeDetailsDialogs.vue')
);
const SystemConfigurationPage = defineAsyncComponent(
  () => import('../../../ee/web/src/view/settings/SystemConfigurationPage.vue')
);
const UsageStatisticsSettings = defineAsyncComponent(
  () => import('../../../packages/web-core/src/view/settings/UsageStatisticsSettings.vue')
);

const area = new URLSearchParams(location.search).get('area');
const idle = area === 'idle-upgrade' || area === 'idle-node' || area === 'idle-management';
const audit = area === 'audit';
const usage = area === 'usage';
const secrets = area === 'secrets' || area === 'node-secrets' || area === 'workspace-secrets';
const longName = new URLSearchParams(location.search).has('long-name');
const locale = new URLSearchParams(location.search).get('locale');
const chinese = locale === 'zh-CN' || (secrets && locale === null);
const tall = new URLSearchParams(location.search).has('tall');
const many = new URLSearchParams(location.search).has('many');
const pending: {
  path: string;
  body?: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}[] = [];
const nodes = Array.from({ length: many ? 85 : 45 }, (_, index) => ({
  id: `node-${index}`,
  displayName: `Node ${index}`,
  connected: true,
  disabled: false,
  ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
  idleUpgradeEnabled: true,
  ...(idle
    ? {
        nodeAppVersion: '0.10.0',
        upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.10.1' }
      }
    : {})
}));
const idleUpgradeEnabled = ref(true);
const deploymentIdleEnabled = ref(false);
let registry = 'https://registry.npmjs.org/';
const settingsSnapshot = () => ({
  nodeIdleUpgradeEnabled: deploymentIdleEnabled.value,
  nodeUpgradeRegistry: registry,
  auditRetentionDays: 180,
  useResourceUrl: true,
  webPushEnabled: false,
  htmlPreviewOrigin: '',
  smtpConfiguration: '{}',
  searxngConfiguration: '{}'
});
const managementWritable = ref(true);

declare global {
  interface Window {
    managementPageFixture: {
      setWritable(value: boolean): void;
      calls(): string[];
      settle(index: number, success: boolean): Promise<void>;
      settlePath(path: string, success: boolean): Promise<void>;
    };
  }
}

window.managementPageFixture = {
  setWritable(value) {
    managementWritable.value = value;
  },
  calls: () => pending.map((entry) => entry.path),
  async settlePath(path, success) {
    const index = pending.findIndex((entry) => entry.path === path);
    if (index < 0) throw new Error(`No pending request ${path}`);
    await window.managementPageFixture.settle(index, success);
  },
  async settle(index, success) {
    const entry = pending[index];
    if (!entry) throw new Error(`No request ${index}`);
    if (!success) entry.reject(new Error('List request failed'));
    else {
      const url = new URL(entry.path, location.origin);
      const page = Number(url.searchParams.get('page') ?? '1');
      if (idle) {
        const pathname = url.pathname;
        if (pathname === '/api/resources') {
          const keyword = url.searchParams.get('keyword') ?? '';
          const filtered = nodes.filter((node) => node.displayName.includes(keyword));
          entry.resolve({
            nodes: filtered.slice((page - 1) * 20, page * 20),
            workspaces: [],
            page,
            pageSize: 20,
            total: filtered.length,
            hasMore: page * 20 < filtered.length
          });
        } else if (pathname.endsWith('/idle-upgrade')) {
          const body = JSON.parse(entry.body ?? '{"enabled":false}') as { enabled?: boolean };
          idleUpgradeEnabled.value = body.enabled === true;
          entry.resolve({ enabled: idleUpgradeEnabled.value });
        } else if (pathname === '/api/system-settings/node-upgrade-registry') {
          registry = JSON.parse(entry.body ?? '{}').registry;
          entry.resolve(settingsSnapshot());
        } else if (pathname === '/api/system-settings/node-idle-upgrade') {
          const body = JSON.parse(entry.body ?? '{"enabled":false}') as { enabled?: boolean };
          deploymentIdleEnabled.value = body.enabled === true;
          entry.resolve(settingsSnapshot());
        } else if (pathname.endsWith('/upgrade-history')) {
          entry.resolve({
            attempts: [
              {
                attemptId: '00000000-0000-4000-8000-000000000001',
                nodeId: 'node-0',
                origin: 'AUTO',
                sourceVersion: '0.10.0',
                targetVersion: '0.10.1',
                state: 'FAILED',
                createdAt: Date.UTC(2026, 11, 6, 10),
                updatedAt: Date.UTC(2026, 11, 6, 10, 1),
                completedAt: Date.UTC(2026, 11, 6, 10, 1),
                failure: {
                  code: 'NODE_UPGRADE_HANDOFF_UNAVAILABLE',
                  message: 'The Node could not hand off the upgrade to its Supervisor.',
                  details: 'handoff channel unavailable',
                  step: 'CLOSING_NODE',
                  kind: 'INSTALL'
                }
              }
            ],
            total: 1
          });
        } else {
          entry.resolve(settingsSnapshot());
        }
      } else if (secrets) {
        if (url.pathname.endsWith('/fixture-secret/value')) {
          entry.resolve({ value: 'demo-token-not-a-real-secret' });
        } else {
          const nodeId = url.searchParams.get('nodeId');
          const workspaceId = url.searchParams.get('workspaceId');
          entry.resolve({
            secrets: [
              {
                id: 'fixture-secret',
                name: longName ? `DEMO_API_TOKEN_${'EXAMPLE_'.repeat(6)}` : 'DEMO_API_TOKEN',
                scope: workspaceId ? 'WORKSPACE' : nodeId ? 'NODE' : 'PERSONAL',
                nodeId,
                workspaceId,
                createdAt: 1,
                updatedAt: 1
              }
            ],
            page: 1,
            pageSize: 20,
            total: 1,
            hasMore: false
          });
        }
      } else if (audit) {
        const total = new URLSearchParams(location.search).has('pages') ? 45 : 0;
        const start = (page - 1) * 20;
        const events = Array.from({ length: Math.max(0, Math.min(20, total - start)) }, (_, i) => ({
          id: `event-${start + i}`,
          occurredAt: Date.now(),
          eventType: 'USER_LOGIN',
          actorUsername: 'Fixture user',
          result: new URLSearchParams(location.search).has('result-colors')
            ? (['SUCCESS', 'DENIED', 'FAILED'] as const)[i % 3]
            : 'SUCCESS'
        }));
        entry.resolve({ events, page, pageSize: 20, total, hasMore: page * 20 < total });
      } else if (usage) {
        const precision = new URLSearchParams(location.search).has('precision');
        const totals = {
          inputTokens: '10',
          outputTokens: '14',
          totalTokens: '24',
          cacheReadTokens: null,
          cacheWriteTokens: null,
          requests: '3',
          completeRequests: '3',
          partialRequests: '0',
          unknownRequests: '0'
        };
        const now = Date.now();
        if (url.pathname.endsWith('/overview'))
          entry.resolve({
            asOf: now,
            availableFrom: now - 86400000,
            firstRecordedAt: now - 1000,
            lastReceivedAt: now,
            last24Hours: totals,
            last7Days: totals,
            selected: totals,
            buckets: [],
            runners: [{ ...totals, key: 'mar-agent', label: 'MAR Agent' }],
            models: [
              {
                ...totals,
                key: 'fixture-model',
                label: 'Fixture model',
                inputTokens: '8',
                outputTokens: '10',
                totalTokens: '18',
                requests: '2',
                completeRequests: '2'
              },
              {
                ...totals,
                key: 'fixture-model-2',
                label: 'Second model',
                inputTokens: '2',
                outputTokens: '4',
                totalTokens: '6',
                requests: '1',
                completeRequests: '1'
              }
            ],
            coverage: 'observed-only'
          });
        else
          entry.resolve({
            records: Array.from({ length: 20 }, (_, i) => ({
              schemaVersion: 1,
              recordId: `page-${page}-${i}`,
              requestId: `page-${page}-${i}`,
              revision: 1,
              scopeId: '00000000-0000-4000-8000-000000000001',
              sessionId: 'session',
              runId: 'run',
              runner: 'mar-agent',
              purpose: 'conversation',
              agentRole: 'root',
              state: 'succeeded',
              coverage: 'request',
              startedAt: now - 1000,
              endedAt: now,
              inputTokens: '10',
              outputTokens: precision && i === 0 ? '1249' : '14',
              totalTokens: precision && i === 0 ? '1259' : '24',
              ...(precision && i === 0 ? { cacheReadTokens: '5', cacheWriteTokens: '2' } : {}),
              mode: 'conversation'
            })),
            total: '40',
            page,
            nextCursor: null
          });
      } else if (area === 'oauth') {
        entry.resolve({ providers: [] });
      } else if (area === 'organization') {
        entry.resolve({ organizations: [] });
      } else {
        const keyword = url.searchParams.get('keyword') ?? '';
        const filtered = nodes.filter((node) => node.displayName.includes(keyword));
        entry.resolve({
          nodes: filtered.slice((page - 1) * 20, page * 20),
          workspaces: [],
          page,
          pageSize: 20,
          total: filtered.length,
          hasMore: page * 20 < filtered.length
        });
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await nextTick();
  }
};

// Props stay reactive so a settled write (or fixture-driven change) is reflected in the dialog.
const IdleNodeFixture = defineComponent({
  setup() {
    return () =>
      h(NodeDetailsDialogs, {
        request,
        nodeOpen: true,
        workspaceOpen: false,
        usageOpen: false,
        node: {
          id: 'node-0',
          label: 'Node 0',
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.10.0',
          nodeVersion: '24',
          connected: true,
          idleUpgradeEnabled: idleUpgradeEnabled.value,
          manageable: true,
          secretManageable: false
        },
        idleUpgradeAdmin: true,
        usageDisabledReason: () => '',
        secretWritable: true,
        onIdleUpgradeChanged: (change: { nodeId: string; enabled: boolean }) => {
          idleUpgradeEnabled.value = change.enabled;
        }
      });
  }
});

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (area === 'templates' || area === 'mail' || area === 'node-versions') {
    const response = await fetch(path, init);
    if (!response.ok)
      throw apiErrorFromResponse(await response.json().catch(() => ({})), response.status);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
  const body = typeof init?.body === 'string' ? init.body : undefined;
  if (
    path.startsWith('/api/resources?') ||
    path === '/api/system-settings/node-upgrade-registry' ||
    path === '/api/system-settings/node-idle-upgrade' ||
    path.startsWith('/api/environment-secrets') ||
    path.startsWith('/api/audit-events?') ||
    path.startsWith('/api/me/usage/') ||
    path === '/api/oauth-providers' ||
    path === '/api/organizations'
  )
    return new Promise<T>((resolve, reject) =>
      pending.push({
        path,
        ...(body === undefined ? {} : { body }),
        resolve: (value) => resolve(value as T),
        reject
      })
    );
  if (path === '/api/nodes') return { nodes } as T;
  if (
    secrets &&
    (path === '/api/connectors/nodes/demo-node/overrides' ||
      path === '/api/connectors/nodes/demo-node/workspaces/demo-workspace/overrides')
  )
    return { overrides: [] } as T;
  if (path === '/api/system-settings' && idle)
    return new Promise<T>((resolve, reject) =>
      pending.push({ path, resolve: (value) => resolve(value as T), reject })
    );
  if (
    (path.startsWith('/api/nodes/node-0/idle-upgrade') ||
      path.startsWith('/api/nodes/node-0/upgrade-history')) &&
    idle
  )
    return new Promise<T>((resolve, reject) =>
      pending.push({
        path,
        ...(body === undefined ? {} : { body }),
        resolve: (value) => resolve(value as T),
        reject
      })
    );
  throw new Error(`Unexpected fixture request: ${path}`);
}

localePreferenceService().setLocale(chinese ? 'zh-CN' : 'en-US');
createTooltipApp({
  render: () =>
    h(
      'div',
      {
        class: 'fixture-scroller',
        style: `display:flex;height:${tall ? 3000 : 560}px;overflow:auto`
      },
      [renderPage()]
    )
})
  .use(i18n)
  .provide(marUiLocaleKey, shallowRef(chinese ? zhCn : en))
  .mount('#app');

function renderPage() {
  switch (area) {
    case 'templates':
      return h(ConversationTemplateManagementPage, {
        request,
        writable: managementWritable.value,
        edition: 'ENTERPRISE',
        nodes: [
          {
            ...nodes[0]!,
            ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 7 },
            capabilities: { conversationHosting: { state: 'AVAILABLE' } }
          }
        ]
      });
    case 'audit':
      return h(AuditManagementPage, { request });
    case 'usage':
      return h(UsageStatisticsSettings, { request });
    case 'oauth':
      return h(OAuthManagementPage, { request, writable: false });
    case 'organization':
      return h(OrganizationManagementPage, { request, writable: false });
    case 'secrets':
      return h(SecretManagementPage, { request, writable: true });
    case 'mail':
    case 'idle-upgrade':
      return h(SystemConfigurationPage, { request, writable: managementWritable.value });
    case 'idle-node':
      return h(IdleNodeFixture);
    case 'node-versions':
    case 'idle-management':
      return h(ResourceManagementPanel, {
        request,
        resourceType: 'NODE',
        writable: true,
        idleUpgradeAdmin: true
      });
    case 'workspace-secrets':
      return h(NodeDetailsDialogs, {
        request,
        nodeOpen: false,
        workspaceOpen: true,
        usageOpen: false,
        workspace: { id: 'demo-workspace', label: 'Example workspace', path: '/example' },
        workspaceNodeId: 'demo-node',
        workspaceSecretManageable: true,
        usageDisabledReason: () => '',
        secretWritable: true
      });
    case 'node-secrets':
      return h(NodeDetailsDialogs, {
        request,
        nodeOpen: true,
        workspaceOpen: false,
        usageOpen: false,
        node: {
          id: 'demo-node',
          label: '研发节点（演示）',
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: '24',
          connected: true,
          secretManageable: true
        },
        usageDisabledReason: () => '',
        secretWritable: true
      });
    default:
      return h(ResourceManagementPanel, { request, resourceType: 'NODE', writable: false });
  }
}
