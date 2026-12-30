<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import ManagementReadFailure from '../settings/ManagementReadFailure.vue';
import { isMiniAppUnavailable } from '../../service/mini-apps/mini-app-access.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { submissionUnknown, submissionError } from '../../service/dialog-submission.js';
import { computed, watch, ref, onBeforeUnmount, onMounted } from 'vue';
import { MarRadioGroup, MarRadio } from '@myagentroam/mar-ui/radio';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { MarMessageBox } from '../../service/message-box-service.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
import { miniAppsRoot } from '../../service/mini-apps/mini-app-runtime-client.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
const props = defineProps<{ app: MiniAppSummary }>();
const emit = defineEmits<{ close: [] }>();
const catalog = useMiniAppCatalog(),
  root = miniAppsRoot + '/' + props.app.appId + '/shares';
interface Grant {
  id: string;
  password: string | null;
  expiresAt: number;
  publicAccess: boolean;
}
const mode = ref('password');
const items = ref<Grant[]>([]),
  days = ref(7),
  open = ref(true),
  reading = ref(false),
  writing = ref(false),
  readFailed = ref(false),
  feedback = ref('');
const busy = computed(() => reading.value || writing.value);
const lifetime = new AbortController();
const current = computed(() => catalog.apps.value.find((item) => item.appId === props.app.appId));
const published = props.app.publishedSnapshotId;
function retire(denial?: unknown) {
  if (lifetime.signal.aborted) return;
  lifetime.abort();
  items.value = [];
  emit('close');
  if (denial) {
    showMessage(errorMessage(denial), 'error', denial);
    void catalog.reconcile();
  }
}
onBeforeUnmount(() => lifetime.abort());
watch(current, (app) => {
  if (!app?.canShare || app.publishedSnapshotId !== published) retire();
});
const link = ({ id, publicAccess }: Grant) =>
  location.origin +
  '/apps/' +
  props.app.appId +
  '/shares/' +
  id +
  (publicAccess ? '/?public=1' : '/');
async function copy(item: Grant) {
  try {
    await navigator.clipboard.writeText(link(item));
    feedback.value = t(item.publicAccess ? 'miniApps.publicCopied' : 'miniApps.copied');
  } catch {
    feedback.value = t('miniApps.manualCopy');
  }
}
async function load() {
  if (busy.value) return;
  reading.value = true;
  try {
    const result = await catalog.http.request<{ items: Grant[] }>(root, {
      signal: lifetime.signal
    });
    if (lifetime.signal.aborted) return;
    items.value = result.items;
    readFailed.value = false;
  } catch (error) {
    if (lifetime.signal.aborted) return;
    if (isMiniAppUnavailable(error)) return retire(error);
    readFailed.value = true;
  } finally {
    reading.value = false;
  }
}
async function create() {
  if (busy.value || readFailed.value) return;
  feedback.value = '';
  writing.value = true;
  try {
    const grant = await catalog.http.request<Grant>(root, {
      method: 'POST',
      body: JSON.stringify({
        snapshotId: published,
        days: days.value,
        publicAccess: mode.value === 'public'
      })
    });
    if (lifetime.signal.aborted) return;
    items.value = [grant, ...items.value].sort((a, b) => b.expiresAt - a.expiresAt);
    showMessage(t('miniApps.linkCreated'), 'success');
    void catalog.reconcile();
  } catch (error) {
    if (lifetime.signal.aborted) return;
    if (isMiniAppUnavailable(error)) return retire(error);
    if (submissionUnknown(error)) readFailed.value = true;
    showMessage(submissionError(error, errorMessage), 'error', error);
  } finally {
    writing.value = false;
  }
}
async function revoke(item: Grant) {
  if (busy.value) return;
  try {
    await MarMessageBox.confirm(t('miniApps.revokePrompt'), t('miniApps.revoke'), {
      type: 'danger',
      signal: lifetime.signal,
      confirmButtonText: t('miniApps.revoke'),
      submit: async (signal) => {
        try {
          await catalog.http.request(root + '/' + item.id, { method: 'DELETE', signal });
        } catch (error) {
          if (isMiniAppUnavailable(error)) retire(error);
          else if (submissionUnknown(error)) {
            // Never offer a passcode whose revocation may have succeeded.
            items.value = items.value.filter((grant) => grant.id !== item.id);
            readFailed.value = true;
          }
          throw error;
        }
      }
    });
  } catch {
    return;
  }
  if (lifetime.signal.aborted) return;
  feedback.value = '';
  items.value = items.value.filter((grant) => grant.id !== item.id);
  showMessage(t('miniApps.linkRevoked'), 'success');
  void catalog.reconcile();
}
onMounted(load);
</script>
<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-model="open"
    @closed="emit('close')"
    :title="t('miniApps.share')"
    :width="560"
    :close-locked="writing"
  >
    <div class="object">{{ (app.published ?? app.draft).name || app.appId }}</div>
    <p v-if="published && app.draftSnapshotId !== published">{{ t('miniApps.publishedOnly') }}</p>
    <template v-if="app.published?.app"
      ><p class="risk">{{ t('miniApps.shareRisk') }}</p>
      <MarRadioGroup v-model="mode" :aria-label="t('miniApps.accessMode')" :disabled="busy"
        ><MarRadio value="password">{{ t('miniApps.passwordMode') }}</MarRadio
        ><MarRadio value="public">{{ t('miniApps.publicShare') }}</MarRadio></MarRadioGroup
      >
      <p v-if="mode === 'public'" role="alert">{{ t('miniApps.publicRisk') }}</p>
      <div class="line">
        <label
          >{{ t('miniApps.days') }}
          <MarInputNumber v-model="days" :min="1" :max="30" :disabled="busy" /></label
        ><MarButton
          type="primary"
          :loading="writing"
          :disabled="busy || readFailed || !current?.enabled"
          @click="create"
          >{{ t('miniApps.newLink') }}</MarButton
        >
      </div>
    </template>
    <p v-if="!current?.enabled">{{ t('miniApps.shareDisabled') }}</p>
    <section>
      <div class="object">{{ t('miniApps.shareList') }}</div>
      <ManagementReadFailure v-if="readFailed" :retrying="reading" @retry="load" />
      <p v-if="feedback" role="status">{{ feedback }}</p>
      <MarRegionStatus
        v-if="!items.length && !readFailed"
        class="mar-region-status--list"
        role="status"
        >{{ t(reading ? 'miniApps.loading' : 'miniApps.noShares') }}</MarRegionStatus
      >
      <div v-for="item in items" :key="item.id" class="grant">
        <div class="line">
          <MarTag effect="plain" :type="item.publicAccess ? 'warning' : 'info'">{{
            t(item.publicAccess ? 'miniApps.publicShare' : 'miniApps.passwordMode')
          }}</MarTag
          ><span v-if="!item.publicAccess"
            >{{ t('miniApps.passcode') }}: <strong>{{ item.password }}</strong></span
          >
        </div>
        <a :href="link(item)" target="_blank" rel="noopener noreferrer">{{ link(item) }}</a>
        <div class="line">
          <span class="expiry"
            >{{ t('miniApps.expires') }} {{ new Date(item.expiresAt).toLocaleString() }}</span
          ><MarButton link icon="copy" @click="copy(item)">{{ t('miniApps.copyLink') }}</MarButton
          ><MarButton link type="danger" :disabled="busy" @click="revoke(item)">{{
            t('miniApps.revoke')
          }}</MarButton>
        </div>
      </div>
    </section>
    <template #footer
      ><MarButton :disabled="writing" @click="open = false">{{
        t('miniApps.close')
      }}</MarButton></template
    >
  </MarDialog>
</template>
<style scoped>
.object {
  font-weight: 500;
  overflow-wrap: anywhere;
}
section,
.grant + .grant {
  border-top: 1px solid var(--mar-workbench-divider);
  padding-top: 16px;
  margin-top: 16px;
}
a {
  display: block;
  user-select: all;
  color: var(--mar-color-accent);
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.risk,
.expiry,
a {
  font-size: var(--mar-font-size-detail);
}
.risk,
.expiry {
  color: var(--mar-text-secondary);
}
p {
  line-height: 1.6;
  margin: 10px 0 16px;
}
.line,
label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.line {
  margin: 12px 0;
}
.line label,
.expiry {
  margin-inline-end: auto;
}
</style>
