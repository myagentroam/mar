import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import { translate } from './locale-preference-service.js';
import { defineAsyncComponent, h } from 'vue';
import type { ManagementPageDefinition } from './management-composition.js';
import logoUrl from '../assets/logo-icon.png';

const loadingComponent = {
  render: () =>
    h(MarLoadingPanel, {
      loading: true,
      variant: 'page',
      'aria-label': translate('common.loading')
    })
};

export type CommonManagementSection =
  | 'resource-nodes'
  | 'resource-workspaces'
  | 'connectors'
  | 'skill-config'
  | 'skill-sources'
  | 'mcp-sources'
  | 'secrets'
  | 'network-proxies'
  | 'mar-agent-models'
  | 'conversation-templates'
  | 'mini-apps'
  | 'configuration'
  | 'system';
export function createCommonManagementPages(): readonly ManagementPageDefinition<CommonManagementSection>[] {
  return [
    {
      id: 'resource-nodes',
      order: 1,
      groupKey: 'navigation.groups.resources',
      labelKey: 'navigation.nodeManagement',
      icon: 'node',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/NodeManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin, nodes, nodeUpgradeProgress, openNodeRegistrationOnEntry }) => ({
        request,
        nodes,
        ...(nodeUpgradeProgress === undefined ? {} : { nodeUpgradeProgress }),
        writable: admin.managementWritable === true,
        idleUpgradeAdmin: admin.isAdmin === true,
        openRegistrationOnEntry: openNodeRegistrationOnEntry === true
      })
    },
    {
      id: 'resource-workspaces',
      order: 2,
      groupKey: 'navigation.groups.resources',
      labelKey: 'navigation.workspaceManagement',
      icon: 'folder',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/WorkspaceManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'mar-agent-models',
      order: 3,
      groupKey: 'navigation.groups.marAgent',
      labelKey: 'navigation.marAgentModels',
      icon: 'model',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/MarAgentModelManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, nodes, admin }) => ({
        request,
        nodes,
        writable: admin.managementWritable === true
      })
    },
    {
      id: 'conversation-templates',
      order: 4,
      groupKey: 'navigation.groups.marAgent',
      labelKey: 'navigation.conversationTemplates',
      icon: 'collection',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/ConversationTemplateManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, nodes, admin }) => ({
        request,
        nodes,
        writable: admin.managementWritable === true
      })
    },
    {
      id: 'connectors',
      order: 101,
      groupKey: 'navigation.groups.marAgent',
      labelKey: 'navigation.connectors',
      icon: 'link',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/ConnectorManagement.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'skill-config',
      order: 102,
      groupKey: 'navigation.groups.capabilities',
      labelKey: 'navigation.skillConfiguration',
      icon: 'skill',
      component: defineAsyncComponent({
        loader: () => import('../view/skill/SkillCenterPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, nodes }) => ({ request, nodes })
    },
    {
      id: 'skill-sources',
      order: 103,
      groupKey: 'navigation.groups.capabilities',
      labelKey: 'navigation.skillSources',
      icon: 'skill-source',
      component: defineAsyncComponent({
        loader: () => import('../view/skill/SkillSourceManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'mcp-sources',
      order: 104,
      groupKey: 'navigation.groups.capabilities',
      labelKey: 'navigation.mcpSources',
      icon: 'connection',
      component: defineAsyncComponent({
        loader: () => import('../view/skill/McpSourceManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'mini-apps',
      order: 105,
      groupKey: 'navigation.groups.capabilities',
      labelKey: 'miniApps.title',
      icon: 'mini-apps',
      component: defineAsyncComponent({
        loader: () => import('../view/mini-apps/MiniAppManagement.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'secrets',
      order: 201,
      groupKey: 'navigation.groups.environment',
      labelKey: 'navigation.secrets',
      icon: 'secret',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/SecretManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'network-proxies',
      order: 202,
      groupKey: 'navigation.groups.environment',
      labelKey: 'networkProxyManagement.title',
      icon: 'web',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/NetworkProxyManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({
        request,
        userId: admin.userId,
        writable: admin.managementWritable === true
      })
    },
    {
      id: 'configuration',
      order: 401,
      groupKey: 'navigation.groups.system',
      labelKey: 'navigation.configuration',
      icon: 'adjustments',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/SystemConfigurationPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'system',
      order: 402,
      groupKey: 'navigation.groups.system',
      labelKey: 'navigation.system',
      icon: 'system',
      component: defineAsyncComponent({
        loader: () => import('../view/SystemInformationPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: () => true,
      props: ({ request, nodes, admin, onlineNodeCount, serverVersion }) => ({
        request,
        authenticated: admin.authenticated,
        logoUrl,
        isAdmin: admin.isAdmin === true,
        canReadSystemStatus: admin.isAdmin === true,
        onlineNodeCount,
        nodeCount: nodes.length,
        ...(serverVersion === undefined ? {} : { serverVersion })
      })
    }
  ];
}
