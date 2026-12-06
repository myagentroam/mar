<script setup lang="ts">
import ResourceManagementPanel from './ResourceManagementPanel.vue';
import type { NodeSummary } from '@myagentroam/web-core/node-model';

defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly openRegistrationOnEntry?: boolean;
  readonly nodes?: readonly NodeSummary[];
  readonly nodeUpgradeProgress?:
    Readonly<Record<string, NonNullable<NodeSummary['upgradeProgress']> | null>> | undefined;
  readonly edition: 'COMMUNITY' | 'ENTERPRISE';
  readonly role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
  readonly licenseFrozen?: boolean;
  readonly idleUpgradeAdmin?: boolean;
}>();

const emit = defineEmits<{ changed: [] }>();
</script>

<template>
  <ResourceManagementPanel
    :request="request"
    :writable="writable"
    :open-registration-on-entry="openRegistrationOnEntry"
    :nodes="nodes"
    :node-upgrade-progress="nodeUpgradeProgress"
    :edition="edition"
    :role="role"
    :license-frozen="licenseFrozen"
    :idle-upgrade-admin="idleUpgradeAdmin === true"
    resource-type="NODE"
    @changed="emit('changed')"
  />
</template>
