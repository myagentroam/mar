<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarTag } from '@myagentroam/mar-ui/tag';
import type { ConnectorOverride, ConnectorTarget } from '@myagentroam/protocol';
import { createConnectorManagementService } from '../../service/connector-management-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { translate } from '../../service/locale-preference-service';
import { errorMessage } from '../../util/workbench-presentation';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  target: ConnectorTarget;
  active: boolean;
  writable: boolean;
}>();
const service = createConnectorManagementService(props.request);
const titleId = useId();
const rows = ref<readonly ConnectorOverride[]>([]);
const loading = ref(false);
const saving = ref<ReadonlySet<string>>(new Set());
const targetKey = computed(() => `${props.target.nodeId}/${props.target.workspaceId ?? ''}`);
let generation = 0;
let disposed = false;
let controller: AbortController | undefined;

async function load(): Promise<void> {
  if (!props.active || disposed) return;
  controller?.abort();
  const requestController = new AbortController();
  controller = requestController;
  const current = ++generation;
  const requestedTarget = targetKey.value;
  loading.value = true;
  try {
    const result = await service.overrides(props.target, requestController.signal);
    if (current === generation && requestedTarget === targetKey.value) rows.value = result;
  } catch (error) {
    if (
      current === generation &&
      requestedTarget === targetKey.value &&
      !requestController.signal.aborted
    ) {
      rows.value = [];
      showMessage(errorMessage(error), 'error', error);
    }
  } finally {
    if (current === generation) loading.value = false;
  }
}

async function setMode(row: ConnectorOverride, mode: ConnectorOverride['mode']): Promise<void> {
  if (!props.writable || saving.value.has(row.instanceId) || mode === row.mode) return;
  const requestedTarget = targetKey.value;
  saving.value = new Set(saving.value).add(row.instanceId);
  try {
    await service.setOverride(props.target, row.instanceId, {
      mode,
      ...(row.custom ? { expectedVersion: row.targetVersion } : {}),
      expectedRevision: row.revision
    });
    if (requestedTarget === targetKey.value && props.active) await load();
  } catch (error) {
    if (!disposed && requestedTarget === targetKey.value && props.active) {
      showMessage(errorMessage(error), 'error', error);
      await load();
    }
  } finally {
    const next = new Set(saving.value);
    next.delete(row.instanceId);
    saving.value = next;
  }
}

watch(
  () => [props.active, targetKey.value] as const,
  ([active]) => {
    controller?.abort();
    generation++;
    rows.value = [];
    if (active) void load();
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  controller?.abort();
});

function effectiveStatus(row: ConnectorOverride) {
  if (!row.enabled) return 'connectorAdministrativelyDisabled';
  if (!row.effectiveEnabled) return 'disabled';
  if (row.requiresTrust) return 'connectorTrustNeeded';
  if (row.conflictCode) return 'connectorConflict';
  return row.shadowed ? 'connectorShadowed' : 'enabled';
}

function statusLabel(status: ConnectorOverride['syncStatus']): string {
  return translate(`marAgentModels.connectorSync.${status}`);
}

function sourceLabel(source: ConnectorOverride['source']): string {
  return translate(`marAgentModels.connectorSource.${source}`);
}

function ownershipLabel(ownership: ConnectorOverride['ownership']): string {
  return ownership.ownerType === 'PERSONAL'
    ? translate('marAgentModels.connectorOwnerPersonal')
    : translate('marAgentModels.connectorOwnerOrganization', {
        value0: ownership.ownerOrganizationId
      });
}
function rowLabel(row: ConnectorOverride): string {
  const name =
    row.custom && row.name && row.sourceId ? `${row.name} · ${row.sourceId}` : row.packageId;
  return `${name} · ${ownershipLabel(row.ownership)}`;
}
</script>

<template>
  <section v-if="active" class="connector-overrides" :aria-labelledby="titleId">
    <header>
      <h3 :id="titleId">{{ translate('marAgentModels.connectorOverrides') }}</h3>
      <MarButton link :icon="marIcon('refresh')" :disabled="loading" @click="load">{{
        translate('marAgentModels.refresh')
      }}</MarButton>
    </header>
    <MarTable :data="rows" row-key="instanceId" :aria-busy="loading">
      <template v-if="loading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        min-width="170"
        prop="packageId"
        sortable
        :label="translate('marAgentModels.connectorName')"
      >
        <template #default="{ row }"
          ><span>{{ rowLabel(row) }}</span>
          <div v-if="row.conflictCode" class="connector-conflict">
            {{ translate('marAgentModels.connectorSourceConflict') }}
          </div></template
        >
      </MarTableColumn>
      <MarTableColumn min-width="145" :label="translate('marAgentModels.connectorEffective')">
        <template #default="{ row }">
          <MarTag :type="effectiveStatus(row) === 'enabled' ? 'success' : 'info'" effect="plain">{{
            translate('marAgentModels.' + effectiveStatus(row))
          }}</MarTag>
          <div>
            {{ sourceLabel(row.source)
            }}<template v-if="row.mode !== 'INHERIT'">
              · {{ translate('marAgentModels.connectorOverridden') }}</template
            >
          </div>
        </template>
      </MarTableColumn>
      <MarTableColumn min-width="150" :label="translate('marAgentModels.connectorSyncStatus')">
        <template #default="{ row }"
          ><MarTag type="info" effect="plain">{{ statusLabel(row.syncStatus) }}</MarTag>
          <div>{{ row.installedVersion ?? '—' }} → {{ row.targetVersion }}</div></template
        >
      </MarTableColumn>
      <MarTableColumn min-width="124" :label="translate('marAgentModels.actions')">
        <template #default="{ row }">
          <MarSelect
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            :aria-label="rowLabel(row)"
            :model-value="row.mode"
            :disabled="!writable || !row.enabled || saving.has(row.instanceId)"
            @update:model-value="setMode(row, $event)"
          >
            <MarOption value="INHERIT" :label="translate('marAgentModels.connectorMode.INHERIT')" />
            <MarOption value="ON" :label="translate('marAgentModels.connectorMode.ON')" />
            <MarOption value="OFF" :label="translate('marAgentModels.connectorMode.OFF')" />
          </MarSelect> </template
      ></MarTableColumn>
    </MarTable>
  </section>
</template>

<style scoped>
.connector-overrides {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 0.6rem;
  border-top: 1px solid var(--mar-border-default);
  padding-top: 0.75rem;
}
.connector-overrides header {
  align-items: center;
  display: flex;
  justify-content: space-between;
  gap: 0.75rem;
}
.connector-overrides h3 {
  font-size: var(--mar-font-size-title);
  margin: 0;
}
.connector-conflict {
  color: var(--mar-color-warning-text);
  overflow-wrap: anywhere;
}
</style>
