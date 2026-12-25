<script setup lang="ts">
import { showMessage } from '@myagentroam/web-core/message-feedback';

import ManagementScope from '@myagentroam/web-core/ManagementScope.vue';
import { managementScopes } from '@/service/management-scopes';
import { computed, onMounted, ref } from 'vue';

import type { OrganizationSummary } from '@/service/enterprise-management-service';
import EnvironmentSecretManager from './EnvironmentSecretManager.vue';
import CorePage from '@myagentroam/web-core/SecretManagementPage.vue';
import { translate } from '@/service/locale-preference-service';
import { errorMessage } from '@myagentroam/web-core/workbench-presentation';

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly edition: 'COMMUNITY' | 'ENTERPRISE';
  readonly role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
}>();
const scopes = computed(() => managementScopes(props));
const selection = ref<'PERSONAL' | 'ORGANIZATION'>('PERSONAL');
const activeScopes = computed(
  () => [scopes.value.length > 1 ? selection.value : 'PERSONAL'] as const
);
const organizations = ref<readonly OrganizationSummary[]>([]);

onMounted(async () => {
  if (scopes.value.length === 1) return;
  try {
    organizations.value = (
      await props.request<{ organizations: readonly OrganizationSummary[] }>('/api/organizations')
    ).organizations;
  } catch (error) {
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.secretManagementPage.unableToLoadOrganizations'),
      'error',
      error
    );
  }
});
</script>

<template>
  <CorePage :request="request" :writable="writable">
    <ManagementScope resource="secret" v-model="selection" :scopes="scopes" />
    <EnvironmentSecretManager
      :request="request"
      :scopes="activeScopes"
      :organizations="organizations"
      :writable="writable"
      :active="true"
    />
  </CorePage>
</template>
