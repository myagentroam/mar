import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import { translate } from '@myagentroam/web-core/locale';
import { defineAsyncComponent, h } from 'vue';
import type { AdminState } from '../service/admin-auth-service.js';
import {
  createManagementComposition,
  type ManagementComposition,
  type ManagementPageDefinition
} from '../service/management-composition.js';
import { createCommonManagementPages } from './common-management.js';

const loadingComponent = {
  render: () =>
    h(MarLoadingPanel, {
      loading: true,
      variant: 'page',
      'aria-label': translate('common.loading')
    })
};

function organizationManagementVisible(admin: AdminState): boolean {
  return admin.edition === 'ENTERPRISE' && (admin.role === 'ADMIN' || admin.role === 'ORG_ADMIN');
}

export function createEnterpriseManagementPages(): readonly ManagementPageDefinition[] {
  return [
    {
      id: 'organizations',
      order: 301,
      groupKey: 'navigation.groups.organization',
      labelKey: 'navigation.organizations',
      icon: 'organization',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/OrganizationManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: organizationManagementVisible,
      props: ({ request, admin }) => ({
        request,
        writable: admin.managementWritable === true
      })
    },
    {
      id: 'users',
      order: 302,
      groupKey: 'navigation.groups.organization',
      labelKey: 'navigation.users',
      icon: 'users',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/EnterpriseUserManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: organizationManagementVisible,
      props: ({ request, admin }) => ({
        request,
        writable: admin.managementWritable === true,
        actorId: admin.userId,
        admin: admin.role === 'ADMIN'
      })
    },
    {
      id: 'oauth',
      order: 303,
      groupKey: 'navigation.groups.organization',
      labelKey: 'navigation.oauth',
      icon: 'oauth',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/OAuthManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: (admin) => admin.edition === 'ENTERPRISE' && admin.role === 'ADMIN',
      props: ({ request, admin }) => ({ request, writable: admin.managementWritable === true })
    },
    {
      id: 'audit',
      order: 304,
      groupKey: 'navigation.groups.organization',
      labelKey: 'navigation.audit',
      icon: 'audit',
      component: defineAsyncComponent({
        loader: () => import('../view/settings/AuditManagementPage.vue'),
        loadingComponent,
        delay: 0
      }),
      visible: organizationManagementVisible,
      props: ({ request }) => ({ request })
    }
  ];
}

export function createEnterpriseManagementComposition(): ManagementComposition {
  return createManagementComposition([
    ...createCommonManagementPages(
      defineAsyncComponent({
        loader: () => import('../view/settings/LicenseManagementPage.vue'),
        loadingComponent,
        delay: 0
      })
    ),
    ...createEnterpriseManagementPages()
  ]);
}
