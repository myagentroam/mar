<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { translate } from '../../service/locale-preference-service.js';
import {
  upgradeFailureDiagnostic,
  type NodeIdleUpgradeService,
  type NodeUpgradeAttemptRecord
} from '../../service/node-idle-upgrade-service.js';
import { managementDateTime } from '../../util/time-presentation.js';
import { errorMessage } from '../../util/workbench-presentation.js';

// Owns the read-only history for one Node. The dialog keys this panel by Node ID
// and mounts it on first visit, so closing or changing the Node discards its pages.
const props = defineProps<{ nodeId: string; service: Pick<NodeIdleUpgradeService, 'history'> }>();
const history = ref<readonly NodeUpgradeAttemptRecord[]>([]);
const historyTotal = ref(0);
const historyLoading = ref(false);
const historyError = ref<string>();
const requestLifetime = new AbortController();
const attemptStateLabel = (state: NodeUpgradeAttemptRecord['state']): string =>
  translate(`generated.nodeDetailsDialogs.idleUpgradeState${state}`);

async function loadNextPage(): Promise<void> {
  if (historyLoading.value) return;
  historyLoading.value = true;
  historyError.value = undefined;
  try {
    const page = await props.service.history(
      props.nodeId,
      { offset: history.value.length, limit: 20 },
      requestLifetime.signal
    );
    if (requestLifetime.signal.aborted) return;
    history.value = [...history.value, ...page.attempts];
    historyTotal.value = page.total;
  } catch (error) {
    if (!requestLifetime.signal.aborted) historyError.value = errorMessage(error);
  } finally {
    historyLoading.value = false;
  }
}

onMounted(() => void loadNextPage());
onBeforeUnmount(() => requestLifetime.abort());
</script>

<template>
  <div class="node-upgrade-history">
    <div v-if="historyError !== undefined" class="history-feedback">
      <p role="alert">{{ historyError }}</p>
      <MarButton link @click="loadNextPage()">{{
        translate('generated.nodeDetailsDialogs.idleUpgradeHistoryRetry')
      }}</MarButton>
    </div>
    <p v-if="historyLoading && history.length === 0" class="history-feedback">
      {{ translate('common.loading') }}
    </p>
    <p v-else-if="history.length === 0 && historyError === undefined" class="history-feedback">
      {{ translate('generated.nodeDetailsDialogs.idleUpgradeHistoryEmpty') }}
    </p>
    <MarTable
      v-if="history.length > 0"
      :data="history"
      row-key="attemptId"
      :aria-label="translate('generated.nodeDetailsDialogs.idleUpgradeTabHistory')"
      class="node-upgrade-history-table"
    >
      <MarTableColumn
        prop="createdAt"
        :label="translate('generated.nodeDetailsDialogs.idleUpgradeHistoryTime')"
        min-width="150"
        ><template #default="{ row }">{{ managementDateTime(row.createdAt) }}</template>
      </MarTableColumn>
      <MarTableColumn
        prop="sourceVersion"
        :label="translate('generated.nodeDetailsDialogs.idleUpgradeHistorySource')"
        min-width="90"
      />
      <MarTableColumn
        prop="targetVersion"
        :label="translate('generated.nodeDetailsDialogs.idleUpgradeHistoryTarget')"
        min-width="90"
      />
      <MarTableColumn
        prop="origin"
        :label="translate('generated.nodeDetailsDialogs.idleUpgradeHistoryOrigin')"
        min-width="80"
        ><template #default="{ row }">{{
          translate(
            row.origin === 'AUTO'
              ? 'generated.nodeDetailsDialogs.idleUpgradeOriginAuto'
              : 'generated.nodeDetailsDialogs.idleUpgradeOriginManual'
          )
        }}</template>
      </MarTableColumn>
      <MarTableColumn
        prop="state"
        :label="translate('generated.nodeDetailsDialogs.idleUpgradeHistoryStatus')"
        min-width="110"
        ><template #default="{ row }">{{ attemptStateLabel(row.state) }}</template>
      </MarTableColumn>
      <MarTableColumn
        :label="translate('generated.nodeDetailsDialogs.idleUpgradeHistoryDiagnostic')"
        min-width="180"
        ><template #default="{ row }">
          <span class="node-upgrade-diagnostic">{{
            upgradeFailureDiagnostic(row.failure) ?? '-'
          }}</span>
        </template>
      </MarTableColumn>
    </MarTable>
    <MarButton
      v-if="history.length < historyTotal && historyError === undefined"
      link
      :loading="historyLoading"
      @click="loadNextPage()"
      >{{ translate('generated.nodeDetailsDialogs.idleUpgradeLoadMore') }}</MarButton
    >
  </div>
</template>

<style scoped>
.node-upgrade-history {
  min-width: 0;
}
.history-feedback {
  margin: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}
.history-feedback p {
  margin: 0;
}
.node-upgrade-diagnostic {
  overflow-wrap: anywhere;
}
</style>
