<script setup lang="ts">
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed } from 'vue';
import { translate } from '../../service/locale-preference-service';

type RuntimeCommand = {
  readonly id: 'npx' | 'git' | 'python' | 'pip';
  readonly command: string;
  readonly available: boolean;
  readonly version?: string;
  readonly path?: string;
};

const props = defineProps<{
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly connected: boolean;
  readonly refreshable?: boolean;
  readonly refreshing?: boolean;
}>();
const emit = defineEmits<{ refresh: [] }>();

// A persisted capability is not evidence of a currently accessible desktop.
const desktopSession = computed(() =>
  props.connected ? props.metadata?.['desktopSession'] : undefined
);
const desktopSessionStatus = computed(() => {
  if (desktopSession.value === 'AVAILABLE')
    return translate('generated.nodeRuntimeEnvironment.desktopSessionAvailable');
  if (desktopSession.value === 'UNAVAILABLE')
    return translate('generated.nodeRuntimeEnvironment.desktopSessionUnavailable');
  return translate('generated.nodeRuntimeEnvironment.desktopSessionUnknown');
});

const rows = computed(() => {
  const value = props.metadata?.['runtimeCommands'];
  if (!Array.isArray(value)) return [];
  return value.filter(isRuntimeCommand);
});

const commandIds = new Set<RuntimeCommand['id']>(['npx', 'git', 'python', 'pip']);

function isRuntimeCommand(value: unknown): value is RuntimeCommand {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return (
    typeof command['id'] === 'string' &&
    commandIds.has(command['id'] as RuntimeCommand['id']) &&
    typeof command['command'] === 'string' &&
    typeof command['available'] === 'boolean' &&
    (command['version'] === undefined || typeof command['version'] === 'string') &&
    (command['path'] === undefined || typeof command['path'] === 'string')
  );
}
</script>

<template>
  <div class="runtime-environment" :class="{ 'runtime-environment--refreshable': refreshable }">
    <div v-if="refreshable" class="runtime-environment-actions">
      <MarButton link :icon="marIcon('refresh')" :loading="refreshing" @click="emit('refresh')">
        {{ translate('generated.nodeDetailsDialogs.refreshCapabilities') }}
      </MarButton>
    </div>
    <div class="runtime-command-row runtime-desktop-session">
      <span>{{ translate('generated.nodeRuntimeEnvironment.desktopSession') }}</span>
      <MarTag :type="desktopSession === 'AVAILABLE' ? 'success' : 'info'" effect="plain">
        {{ desktopSessionStatus }}
      </MarTag>
    </div>
    <div v-if="rows.length" class="runtime-command-list">
      <div v-for="row in rows" :key="row.id" class="runtime-command-row">
        <code>{{ row.command }}</code>
        <MarTag :type="row.available ? 'success' : 'info'" effect="plain">
          {{
            row.available
              ? translate('generated.nodeRuntimeEnvironment.available')
              : translate('generated.nodeRuntimeEnvironment.notFound')
          }}
        </MarTag>
        <span v-if="row.version" class="runtime-command-version">{{ row.version }}</span>
        <span v-tooltip="row.path" v-if="row.path" class="runtime-command-path">{{
          row.path
        }}</span>
      </div>
    </div>
    <span v-else>{{ translate('generated.nodeRuntimeEnvironment.commandsNotReported') }}</span>
  </div>
</template>

<style scoped>
.runtime-environment {
  position: relative;
  display: grid;
  gap: 8px;
  min-width: 0;
}

.runtime-environment--refreshable {
  padding-inline-end: 10rem;
}

.runtime-environment-actions {
  position: absolute;
  inset-block-start: 0;
  inset-inline-end: 0;
  z-index: 1;
  white-space: nowrap;
}

.runtime-command-list {
  display: grid;
  gap: 8px;
}

.runtime-command-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.runtime-command-row code {
  flex: 0 0 54px;
  color: var(--mar-text-primary);
}

.runtime-desktop-session {
  flex-wrap: wrap;
  color: var(--mar-text-primary);
}

.runtime-command-version {
  flex: none;
  white-space: nowrap;
}

.runtime-command-path {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 520px) {
  .runtime-environment--refreshable {
    padding-inline-end: 0;
  }

  .runtime-environment-actions {
    position: static;
    display: flex;
    justify-content: flex-end;
  }
}
</style>
