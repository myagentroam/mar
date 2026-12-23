<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { ref, onMounted } from 'vue';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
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
const publicAccess = ref(false);
const items = ref<Grant[]>([]),
  days = ref(7),
  open = ref(true),
  busy = ref(false),
  error = ref(''),
  feedback = ref('');
const published = ref(props.app.publishedSnapshotId);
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
async function update(action?: 'create' | 'revoke', id?: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  feedback.value = '';
  try {
    if (action === 'create') {
      if (!published.value) {
        await catalog.release(props.app, 'publish');
        published.value = props.app.draftSnapshotId;
      }
      await catalog.http.request(root, {
        method: 'POST',
        body: JSON.stringify({
          snapshotId: published.value,
          days: days.value,
          publicAccess: publicAccess.value
        })
      });
    } else if (action === 'revoke')
      await catalog.http.request(root + '/' + id, { method: 'DELETE' });
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    try {
      items.value = (await catalog.http.request<{ items: typeof items.value }>(root)).items;
    } catch (e) {
      error.value = errorMessage(e);
    }
    if (action) void catalog.refresh();
    busy.value = false;
  }
}
onMounted(() => update());
</script>
<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-model="open"
    :title="t('miniApps.share')"
    :width="520"
    @closed="emit('close')"
  >
    <MarCheckbox v-model="publicAccess" :disabled="busy">{{
      t('miniApps.publicShare')
    }}</MarCheckbox>
    <p v-if="publicAccess" role="alert">
      <strong>{{ t('miniApps.publicRisk') }}</strong>
    </p>
    <p>{{ t('miniApps.shareRisk') }}</p>
    <p v-if="published && app.draftSnapshotId !== published">{{ t('miniApps.publishedOnly') }}</p>
    <div class="share-actions">
      <label>{{ t('miniApps.days') }} <MarInputNumber v-model="days" :min="1" :max="30" /></label
      ><MarButton type="primary" :disabled="busy || !app.enabled" @click="update('create')">{{
        t(published ? 'miniApps.newLink' : 'miniApps.publishShare')
      }}</MarButton>
    </div>
    <p v-if="error" role="alert">
      {{ error }} <MarButton text @click="update()">{{ t('miniApps.refresh') }}</MarButton>
    </p>
    <p role="status">{{ feedback }}</p>
    <section v-for="item in items" :key="item.id">
      <a :href="link(item)" target="_blank" rel="noopener noreferrer">{{ link(item) }}</a>
      <p>
        <strong v-if="item.publicAccess">{{ t('miniApps.publicShare') }}</strong
        ><template v-else
          >{{ t('miniApps.passcode') }}: <strong>{{ item.password }}</strong></template
        >
        · {{ t('miniApps.expires') }} {{ new Date(item.expiresAt).toLocaleString() }}
      </p>
      <div class="share-actions">
        <MarButton @click="copy(item)">{{ t('miniApps.copyLink') }}</MarButton
        ><MarButton type="danger" text :disabled="busy" @click="update('revoke', item.id)">{{
          t('miniApps.revoke')
        }}</MarButton>
      </div>
    </section>
  </MarDialog>
</template>
<style scoped>
section {
  border-top: 1px solid var(--mar-workbench-divider);
  padding-block: 12px;
  overflow-wrap: anywhere;
}
a {
  user-select: all;
  color: var(--mar-color-accent);
  text-underline-offset: 3px;
}
p {
  line-height: 1.55;
  margin-block: 8px;
}
p:empty {
  display: none;
}
.share-actions label {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.share-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
