<script setup lang="ts">
import { MarTabPane, MarTabs } from '@myagentroam/mar-ui/tabs';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { computed, ref, type Component } from 'vue';
import { translate } from '../service/locale-preference-service.js';
import UsageStatisticsSettings from './settings/UsageStatisticsSettings.vue';
import SystemStatusDashboard from './SystemStatusDashboard.vue';

import { createSystemStatusService } from '../service/system-status-service.js';
const props = defineProps<{
  readonly authenticated: boolean;
  readonly logoUrl: string;
  readonly onlineNodeCount: number;
  readonly nodeCount: number;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly isAdmin: boolean;
  readonly canReadSystemStatus: boolean;
  readonly serverVersion?: string;
  readonly extension?: Component;
}>();
const emit = defineEmits<{ extensionChanged: [] }>();
const activeTab = ref<'status' | 'usage' | 'version'>('status');
const statusService = computed(() =>
  createSystemStatusService(props.request, props.canReadSystemStatus)
);
function msg(key: string): string {
  return translate(`systemInformation.status.${key}`);
}
</script>

<template>
  <section class="system-information">
    <MarTabs v-model="activeTab" activation-mode="manual" :label="msg('tabsLabel')">
      <MarTabPane name="status" :label="msg('tabStatus')">
        <div v-if="statusService && activeTab === 'status'" class="system-information__panel">
          <SystemStatusDashboard :service="statusService" />
        </div>
        <div v-else class="system-information__panel">
          <section class="system-information__legacy-status" :aria-label="msg('overviewLabel')">
            <h2>{{ msg('overview') }}</h2>
            <dl>
              <div>
                <dt>{{ msg('webConsole') }}</dt>
                <dd>
                  <MarTag type="success" effect="light">{{ msg('state.normal') }}</MarTag>
                </dd>
              </div>
              <div>
                <dt>{{ msg('serverConnection') }}</dt>
                <dd>
                  <MarTag :type="authenticated ? 'success' : 'info'" effect="light">{{
                    authenticated ? msg('connected') : msg('disconnected')
                  }}</MarTag>
                </dd>
              </div>
              <div>
                <dt>{{ msg('nodeConnections') }}</dt>
                <dd>
                  <MarTag :type="onlineNodeCount > 0 ? 'success' : 'info'" effect="light"
                    >{{ onlineNodeCount }}/{{ nodeCount }}</MarTag
                  >
                </dd>
              </div>
            </dl>
          </section>
        </div>
      </MarTabPane>
      <MarTabPane v-if="isAdmin" name="usage" :label="translate('usageStatistics.title')">
        <UsageStatisticsSettings v-if="activeTab === 'usage'" :request="request" deployment />
      </MarTabPane>
      <MarTabPane name="version" :label="msg('tabVersion')">
        <section class="system-information__panel">
          <div
            class="system-brand"
            :aria-label="translate('generated.settingsContent.myAgentRoamVersion')"
          >
            <img :src="logoUrl" alt="" />
            <div>
              <strong>{{ translate('common.productName') }}</strong>
              <code>{{ serverVersion ?? translate('generated.settingsContent.unknown') }}</code>
            </div>
          </div>
          <component
            v-if="activeTab === 'version' && isAdmin && extension"
            :is="extension"
            embedded
            :request="request"
            @imported="emit('extensionChanged')"
          />
        </section>
      </MarTabPane>
    </MarTabs>
  </section>
</template>

<style scoped>
.system-information {
  width: 100%;
  min-height: 0;
  flex: 1;
  box-sizing: border-box;
  padding: 20px 24px;
  overflow: auto;
  background: var(--mar-bg-panel);
}
.system-information:has(.mar-page-loading-state) {
  display: flex;
  flex-direction: column;
}
.system-information:has(.mar-page-loading-state)
  :deep(:is(.mar-ui-tabs, .mar-ui-tabs__content, .mar-ui-tab-pane, .system-information__panel)) {
  display: flex;
  flex-direction: column;
  flex: 1;
}
.system-information__panel {
  max-inline-size: var(--mar-page-content-max-width);
  padding-top: 12px;
}
.system-brand {
  display: flex;
  align-items: center;
  gap: 16px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--mar-border-subtle);
}
.system-brand img {
  width: 72px;
  height: 72px;
}
.system-brand div {
  display: grid;
  gap: 5px;
}
.system-brand strong {
  font-size: var(--mar-font-size-page-title);
  letter-spacing: -0.02em;
}
.system-brand code {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.system-information__legacy-status h2 {
  font-size: var(--mar-font-size-body);
}
.system-information__legacy-status dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.75rem;
  margin: 0;
}
.system-information__legacy-status dl > div {
  display: grid;
  gap: 0.25rem;
  padding: 0.625rem 0.75rem;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-bg-subtle);
}
.system-information__legacy-status dd {
  margin: 0;
}
@media (max-width: 767px) {
  .system-information {
    padding: 16px;
  }
  .system-information__legacy-status dl {
    grid-template-columns: 1fr;
    gap: 0.5rem;
  }
  .system-information__legacy-status dl > div {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.5rem;
  }
}
</style>
