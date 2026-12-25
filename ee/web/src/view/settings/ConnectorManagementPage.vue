<script setup lang="ts">
import { canSelectOrganization as allowsOrganizationScope } from '@/service/management-scopes';
import { MarCascader } from '@myagentroam/mar-ui/cascader';
import { MarFormItem } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onMounted, ref } from 'vue';
import CorePage from '@myagentroam/web-core/ConnectorManagement.vue';
import ConnectorGrantExtension from './ConnectorGrantExtension.vue';
import { createModelCredentialOwnershipService } from '@/service/model-credential-ownership-service';
import { translate } from '@/service/locale-preference-service';
const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  edition: 'COMMUNITY' | 'ENTERPRISE';
  role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
  organizationId: number | null;
}>();
const connectorOwnership = createModelCredentialOwnershipService(
  props.request,
  () => props,
  'MODEL'
);
const canSelectOrganization = computed(() => allowsOrganizationScope(props));
onMounted(() => {
  void connectorOwnership.loadOrganizations();
});
const connectorGrants = ref<InstanceType<typeof ConnectorGrantExtension>>();
</script>
<template>
  <section class="mar-management-page">
    <CorePage
      :organization-scope="canSelectOrganization"
      :request="request"
      :writable="writable"
      :ownership="connectorOwnership.serializeModel"
      :ownership-context="connectorOwnership.draft"
      :ownership-rules="connectorOwnership.rules.value"
      :prepare-ownership="connectorOwnership.prepare"
      :ownership-label="connectorOwnership.label"
    >
      <template #owner-picker>
        <MarFormItem :label="translate('marAgentModels.connectorOwnership')">
          <MarSelect
            v-model="connectorOwnership.draft.ownerType"
            :disabled="canSelectOrganization ? undefined : true"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              :label="translate('marAgentModels.codexCredentialScopePersonal')"
              value="PERSONAL"
            />
            <MarOption
              v-if="canSelectOrganization"
              :label="translate('marAgentModels.codexCredentialScopeOrganizationOption')"
              value="ORGANIZATION"
            />
          </MarSelect>
        </MarFormItem>
        <MarFormItem
          v-if="connectorOwnership.draft.ownerType === 'ORGANIZATION'"
          :label="translate('marAgentModels.organization')"
          prop="ownerOrganizationId"
        >
          <MarCascader
            v-model="connectorOwnership.draft.ownerOrganizationId"
            filterable
            :options="connectorOwnership.organizationOptions.value"
            :props="{ checkStrictly: true, emitPath: false }"
            :clear-icon="marIcon('clear-input')"
          />
        </MarFormItem>
        <p class="ownership-hint">{{ translate('marAgentModels.connectorOwnershipHint') }}</p>
      </template>
      <template #actions="{ instance, template }">
        <MarButton
          v-if="instance.ownership.ownerType === 'ORGANIZATION'"
          link
          :icon="marIcon('share')"
          :disabled="!writable"
          @click="
            connectorGrants?.open(instance, template?.capabilities.includes('SCRIPT') === true)
          "
          >{{ translate('common.grant') }}</MarButton
        >
      </template> </CorePage
    ><ConnectorGrantExtension ref="connectorGrants" :request="request" :writable="writable" />
  </section>
</template>
<style scoped>
.ownership-hint {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  margin: 0 0 1rem;
}
</style>
