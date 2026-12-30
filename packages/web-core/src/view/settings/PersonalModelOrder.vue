<script setup lang="ts">
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import ManagementReadFailure from './ManagementReadFailure.vue';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { createModelManagementCollectionService } from '../../service/model-management-collection-service.js';
import { createManagementOrderState } from '../../service/management-order-state.js';
import { useOrderLeave } from '../../service/settings-navigation.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { submissionUnknown, submissionError } from '../../service/dialog-submission.js';
import { errorMessage } from '../../util/error-presentation.js';
import { protocolLabel } from './model-protocol-label.js';
const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
}>();
// The personal endpoint owns name deduplication and the complete authorized order.
const collection = createModelManagementCollectionService(
  props.request,
  '/api/mar-agent/models',
  () => true
);
const { models, loading, ready, savingOrder } = collection;
const order = createManagementOrderState(
  models,
  () => props.writable && ready.value && !savingOrder.value
);
const { sorting, draggedId } = order;
useOrderLeave(order, savingOrder, models);
const list = ref<HTMLOListElement>();
const adjust = ref<InstanceType<typeof MarButton>>();
async function start(event?: MouseEvent) {
  collection.invalidateRead();
  order.startSorting();
  if (event?.detail === 0) {
    await nextTick();
    list.value?.querySelector<HTMLButtonElement>('button[data-step]:enabled')?.focus();
  }
}
async function cancel(event?: MouseEvent) {
  order.cancelSorting();
  status.value = '';
  if (event?.detail === 0) {
    await nextTick();
    adjust.value?.focus();
  }
}
const status = ref('');

let disposed = false;
async function refresh() {
  status.value = '';
  try {
    await collection.load();
  } catch (e) {
    if (ready.value) showMessage(t('common.refreshFailed'), 'error', e);
  }
}
watch(
  () => props.writable,
  (writable) => {
    if (writable || !sorting.value) return;
    status.value = '';
    order.finishSorting();
    if (!savingOrder.value) void refresh();
  }
);
async function save() {
  if (!props.writable || !sorting.value || savingOrder.value) return;
  try {
    if (!(await collection.saveOrder())) return;
    order.finishSorting();
    status.value = '';
    showMessage(t('marAgentModels.personalOrderSaved'), 'success');
  } catch (e) {
    if (disposed) return;
    showMessage(submissionError(e, errorMessage), 'error');
    // Access can return after the draft was discarded but before the PUT settles.
    if (submissionUnknown(e) || !sorting.value || !props.writable) {
      order.finishSorting();
      await refresh();
    }
  }
}
async function move(id: string, delta: number, event: MouseEvent) {
  const row = (event.currentTarget as HTMLElement).closest('li');
  order.moveBy(id, delta);
  const position = models.value.findIndex((item) => item.id === id);
  const item = models.value[position];
  if (item) status.value = t('navigation.order.moved', { name: item.name, position: position + 1 });
  await nextTick();
  (
    row?.querySelector<HTMLButtonElement>('button[data-step="' + delta + '"]:enabled') ??
    row?.querySelector<HTMLButtonElement>('button:enabled')
  )?.focus();
}
onMounted(refresh);
onBeforeUnmount(() => {
  disposed = true;
  collection.dispose();
});
</script>
<template>
  <section class="mar-settings-page" data-testid="personal-model-order">
    <header class="mar-settings-heading">
      <h2 class="mar-settings-page-title">{{ t('marAgentModels.personalOrderTab') }}</h2>
    </header>
    <p class="mar-settings-page-summary">{{ t('marAgentModels.personalOrderHint') }}</p>
    <p v-if="!writable" role="status" class="mar-settings-group-help">
      {{ t('navigation.order.readonly') }}
    </p>
    <div class="model-actions mar-settings-list-toolbar">
      <MarButton
        v-if="!sorting"
        icon="refresh"
        :disabled="loading || savingOrder"
        :loading="loading && ready"
        @click="refresh"
        >{{ t('marAgentModels.refresh') }}</MarButton
      >
      <MarButton
        v-if="writable && !sorting && ready && models.length > 1"
        icon="queue"
        ref="adjust"
        :disabled="savingOrder"
        @click="start"
        >{{ t('marAgentModels.adjustPersonalOrder') }}</MarButton
      >
      <template v-if="sorting"
        ><MarButton type="primary" icon="check" :loading="savingOrder" @click="save">{{
          t('marAgentModels.saveOrder')
        }}</MarButton
        ><MarButton icon="close" :disabled="savingOrder" @click="cancel">{{
          t('marAgentModels.cancel')
        }}</MarButton></template
      >
    </div>
    <div role="status" class="announcement">{{ status }}</div>
    <ManagementReadFailure
      v-if="collection.failed.value && !ready"
      :retrying="loading"
      @retry="refresh"
    />
    <div
      v-else-if="loading && !ready"
      class="mar-page-loading-state"
      role="progressbar"
      :aria-label="t('common.loading')"
    >
      <MarBusyIndicator />
    </div>
    <p v-else-if="ready && !models.length">{{ t('navigation.order.empty') }}</p>
    <ol ref="list" v-else :aria-busy="savingOrder">
      <li
        v-for="(model, index) of models"
        :key="model.id"
        @dragenter.prevent="order.dragOver(model.id)"
        @dragover.prevent
      >
        <span
          v-if="sorting"
          class="handle"
          :draggable="!savingOrder"
          @dragstart="order.dragStart(model.id, $event)"
          @dragend="draggedId = undefined"
          ><MarIcon name="queue" /> {{ index + 1 }}</span
        >
        <div class="model">
          {{ model.name }}
          <div class="meta">{{ protocolLabel(model) }} · {{ model.modelId }}</div>
        </div>
        <div v-if="sorting" class="move-pair" role="group" :aria-label="model.name">
          <MarButton
            v-for="step in [-1, 1]"
            :key="step"
            link
            :data-step="step"
            :aria-label="
              t(step < 0 ? 'navigation.order.up' : 'navigation.order.down', { name: model.name })
            "
            :disabled="savingOrder || !models[index + step]"
            :icon="step < 0 ? 'chevron-up' : 'chevron-down'"
            @click="move(model.id, step, $event)"
            >{{
              t(step < 0 ? 'navigation.order.upLabel' : 'navigation.order.downLabel')
            }}</MarButton
          >
        </div>
      </li>
    </ol>
  </section>
</template>
<style scoped>
section > .model-actions {
  margin-top: 12px;
}
.model-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}
.move-pair {
  display: inline-flex;
  flex: none;
}
.move-pair .mar-ui-button {
  min-block-size: var(--mar-ui-compact-control-size);
  white-space: nowrap;
}
ol {
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
}
li,
.model-actions,
.handle {
  display: flex;
  align-items: center;
  gap: 8px;
}
.model-actions {
  flex-wrap: wrap;
}
li {
  padding: 12px 0;
  border-bottom: 1px solid var(--mar-border-default);
}
.model {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.handle {
  cursor: grab;
  font-variant-numeric: tabular-nums;
}
.meta,
.handle {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.meta {
  margin-top: 4px;
}
.announcement {
  position: absolute;
  clip-path: inset(50%);
  width: 1px;
  height: 1px;
  overflow: hidden;
}
</style>
