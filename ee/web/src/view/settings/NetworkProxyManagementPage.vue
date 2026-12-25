<script setup lang="ts">
import { canSelectOrganization } from '@/service/management-scopes';
import { onMounted, ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import CorePage from '@myagentroam/web-core/NetworkProxyManagementPage.vue';
import GrantDialog from './ConnectorGrantExtension.vue';
import { createModelCredentialOwnershipService } from '@/service/model-credential-ownership-service';
import { translate } from '@/service/locale-preference-service';
const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  userId?: number;
  edition: 'COMMUNITY' | 'ENTERPRISE';
  role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
  organizationId: number | null;
}>();
const { loadOrganizations, organizationOptions, label } = createModelCredentialOwnershipService(
  props.request,
  () => props,
  'MODEL'
);
const grants = ref<InstanceType<typeof GrantDialog>>();
onMounted(loadOrganizations);
</script>
<template>
  <CorePage
    :organization-scope="canSelectOrganization(props)"
    :request="request"
    :user-id="userId"
    :writable="writable"
    :organization-options="organizationOptions"
    :ownership-label="label"
  >
    <template #resource-actions="{ proxy }"
      ><MarButton
        v-if="proxy.ownership.ownerType === 'ORGANIZATION'"
        link
        :icon="marIcon('share')"
        :disabled="!writable"
        @click="grants?.open(proxy)"
        >{{ translate('common.grant') }}</MarButton
      ></template
    >
    <template #extensions
      ><GrantDialog ref="grants" :request="request" :writable="writable"
    /></template>
  </CorePage>
</template>
