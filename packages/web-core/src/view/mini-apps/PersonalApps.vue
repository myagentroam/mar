<script setup lang="ts">
import { onMounted, shallowRef } from 'vue';
import { showMessage } from '../../service/message-feedback-service.js';
import { submissionError } from '../../service/dialog-submission.js';
import { errorMessage } from '../../util/error-presentation.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
import MiniAppSettings from './MiniAppSettings.vue';
import MiniAppShares from './MiniAppShares.vue';
import MiniAppPersonal from './MiniAppPersonal.vue';
const catalog = useMiniAppCatalog();
const pending = catalog.pendingPreferences;
const sharing = shallowRef<MiniAppSummary>();
const settings = shallowRef<MiniAppSummary>();
async function setEnabled(app: MiniAppSummary, enabled: boolean | null) {
  const requests = pending.value;
  if (requests.has(app.appId)) return;
  requests.add(app.appId);
  try {
    await catalog.prefer(app, { enabled });
  } catch (e) {
    if (requests === pending.value) showMessage(submissionError(e, errorMessage), 'error', e);
  } finally {
    requests.delete(app.appId);
  }
}
onMounted(() => {
  void catalog.refresh();
});
</script>
<template>
  <section class="mar-settings-page" data-testid="personal-apps">
    <MiniAppPersonal
      :pending="pending"
      @enable="setEnabled"
      @settings="settings = $event"
      @share="sharing = $event"
    />
    <MiniAppShares v-if="sharing" :app="sharing" @close="sharing = undefined" />
    <MiniAppSettings v-if="settings" :app="settings" :draft="false" @close="settings = undefined" />
  </section>
</template>
