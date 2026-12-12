<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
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
const rows = ref<readonly ConnectorOverride[]>([]);
const loading = ref(false);
const saving = ref<ReadonlySet<string>>(new Set());
const targetKey = computed(() => `${props.target.nodeId}/${props.target.workspaceId ?? ''}`);
let generation = 0;
let controller: AbortController | undefined;

async function load(): Promise<void> {
  if (!props.active) return;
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
    )
      showMessage(errorMessage(error), 'error', error);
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
    if (requestedTarget === targetKey.value && props.active) {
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
  generation++;
  controller?.abort();
});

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
  <section v-if="active" class="connector-overrides" aria-labelledby="connector-overrides-title">
    <header>
      <h3 id="connector-overrides-title">{{ translate('marAgentModels.connectorOverrides') }}</h3>
      <MarButton :disabled="loading" @click="load">{{
        translate('marAgentModels.refresh')
      }}</MarButton>
    </header>
    <p class="connector-overrides-hint">{{ translate('marAgentModels.connectorOverridesHint') }}</p>
    <div v-if="rows.length === 0 && !loading" class="connector-overrides-empty">
      {{ translate('marAgentModels.connectorOverridesEmpty') }}
    </div>
    <div v-for="row in rows" :key="row.instanceId" class="connector-override-row">
      <div class="connector-override-info">
        <strong>{{ rowLabel(row) }}</strong>
        <span
          >{{ translate('marAgentModels.connectorEffective') }}:
          {{
            row.effectiveEnabled
              ? translate('marAgentModels.enabled')
              : translate('marAgentModels.disabled')
          }}
          · {{ sourceLabel(row.source) }}
          <template v-if="row.mode !== 'INHERIT'"
            >· {{ translate('marAgentModels.connectorOverridden') }}</template
          ></span
        >
        <span
          >{{ translate('marAgentModels.connectorSyncStatus') }}:
          {{ statusLabel(row.syncStatus) }} ({{ row.installedVersion ?? '—' }} →
          {{ row.targetVersion }})
        </span>
        <span v-if="row.conflictCode" class="connector-conflict">{{
          translate('marAgentModels.connectorSourceConflict')
        }}</span>
      </div>
      <MarTag v-if="!row.enabled" type="info" effect="plain">{{
        translate('marAgentModels.connectorAdministrativelyDisabled')
      }}</MarTag>
      <MarSelect
        :aria-label="rowLabel(row)"
        :model-value="row.mode"
        :disabled="!writable || !row.enabled || saving.has(row.instanceId)"
        @update:model-value="setMode(row, $event)"
      >
        <MarOption value="INHERIT" :label="translate('marAgentModels.connectorMode.INHERIT')" />
        <MarOption value="ON" :label="translate('marAgentModels.connectorMode.ON')" />
        <MarOption value="OFF" :label="translate('marAgentModels.connectorMode.OFF')" />
      </MarSelect>
    </div>
  </section>
</template>

<style scoped>
.connector-overrides {
  display: grid;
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
.connector-overrides-hint,
.connector-overrides-empty {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  margin: 0;
}
.connector-override-row {
  align-items: center;
  border-bottom: 1px solid var(--mar-border-subtle);
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  justify-content: space-between;
  padding: 0.5rem 0;
}
.connector-override-info {
  overflow-wrap: anywhere;
  display: grid;
  gap: 0.25rem;
  min-width: 0;
}
.connector-override-info span {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.connector-override-info .connector-conflict {
  color: var(--mar-color-warning-text);
}
</style>
