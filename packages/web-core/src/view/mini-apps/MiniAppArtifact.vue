<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { computed, inject, ref } from 'vue';
import type { MiniAppArtifactReference } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { translate as t } from '../../service/locale-preference-service.js';
import { MINI_APP_CATALOG, miniAppUrl } from '../../service/mini-apps/mini-app-catalog-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import MiniAppIcon from './MiniAppIcon.vue';
import MiniAppPage from './MiniAppPage.vue';
import MiniAppShares from './MiniAppShares.vue';
/** History holds a public snapshot reference. Only a user gesture opens a live instance. */
const props = defineProps<{ artifact: MiniAppArtifactReference }>();
const catalog = inject(MINI_APP_CATALOG, null);
const current = computed(() => catalog?.apps.value.find((a) => a.appId === props.artifact.appId));
const published = computed(() => current.value?.publishedSnapshotId === props.artifact.snapshotId);
const draft = computed(() => current.value?.draftSnapshotId === props.artifact.snapshotId);
const href = computed(
  () => `/apps/${props.artifact.appId}/snapshots/${props.artifact.snapshotId}/`
);
const identity = ref<{ name: string; icon: string | undefined }>();
const manifest = computed(() =>
  published.value ? current.value?.published : draft.value ? current.value?.draft : undefined
);
const title = computed(() => manifest.value?.name ?? props.artifact.name ?? t('miniApps.title'));
const description = computed(() => manifest.value?.description ?? props.artifact.description);
const visible = ref(false),
  full = ref(false),
  sharing = ref(false),
  surface = ref<'standalone' | 'widget'>('standalone');
function open(e: MouseEvent) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.button !== 0 || !catalog) return;
  e.preventDefault();
  catalog.previewGeneration.value++;
  surface.value = 'standalone';
  identity.value = undefined;
  visible.value = true;
}
async function act(kind: 'pin' | 'publish') {
  const app = current.value;
  if (!catalog || !app) return;
  try {
    if (kind === 'publish') await catalog.release(app, 'publish');
    else await catalog.togglePin(app);
  } catch (e) {
    showMessage(errorMessage(e), 'error', e);
  }
}
</script>
<template>
  <section class="artifact">
    <a :href="href" target="_blank" rel="noopener" @click="open"
      ><MiniAppIcon
        v-if="current && (published || current.canManage)"
        class="artifact-icon"
        :app="current"
        :snapshot="artifact.snapshotId"
        :label="title"
      /><strong>{{ title }}</strong> ·
      {{
        t(
          published
            ? 'miniApps.published'
            : draft
              ? 'miniApps.unpublished'
              : current
                ? 'miniApps.historical'
                : 'miniApps.preview'
        )
      }}<small v-if="description">{{ description }}</small></a
    >
    <a :href="href" target="_blank" rel="noopener">{{ t('miniApps.independent') }} ↗</a>
    <template v-if="current && catalog">
      <MarButton
        v-if="draft && !published && current.canManage && !current.organizationId"
        text
        :disabled="catalog.busy.value"
        @click="act('publish')"
        >{{ t('miniApps.publish') }}</MarButton
      >
      <MarButton
        v-if="published && current.enabled"
        :disabled="catalog.busy.value"
        text
        @click="act('pin')"
        >{{ t(current.pinOrder === null ? 'miniApps.pin' : 'miniApps.unpin') }}</MarButton
      >
      <MarButton v-if="published && current.canShare" text @click="sharing = true">{{
        t('miniApps.share')
      }}</MarButton>
      <a
        v-if="current.published && !published"
        :href="miniAppUrl(current)"
        target="_blank"
        rel="noopener"
        >{{ t('miniApps.currentRelease') }}</a
      >
      <MiniAppShares v-if="sharing && published" :app="current" @close="sharing = false" />
    </template>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="visible"
      v-model="visible"
      :title="identity?.name ?? title"
      :fullscreen="full"
      append-to-body
      width="min(960px,95vw)"
    >
      <template #header="{ titleId, titleClass }">
        <h2 :id="titleId" :class="titleClass">
          <img
            v-if="identity?.icon"
            class="preview-icon"
            :src="identity.icon"
            width="24"
            height="24"
            alt=""
          />{{ identity?.name ?? title }}
        </h2>
      </template>
      <div class="actions">
        <MarButton
          v-if="artifact.widget"
          text
          @click="surface = surface === 'widget' ? 'standalone' : 'widget'"
          >{{ t(surface === 'widget' ? 'miniApps.mainView' : 'miniApps.previewWidget') }}</MarButton
        ><MarButton text @click="full = !full">{{ t('miniApps.fullscreen') }}</MarButton
        ><a :href="href" target="_blank" rel="noopener">{{ t('miniApps.independent') }} ↗</a>
      </div>
      <div class="preview" :class="{ full }">
        <MiniAppPage
          :key="surface"
          :app-id="artifact.appId"
          :snapshot-id="artifact.snapshotId"
          preview
          :embedded="surface"
          @identity="identity = $event"
          @dismiss="visible = false"
        />
      </div>
    </MarDialog>
  </section>
</template>
<style scoped>
.preview-icon {
  vertical-align: middle;
  margin-inline-end: 8px;
  border-radius: 22%;
}
.artifact .artifact-icon {
  border-radius: 5px;
  float: inline-start;
  width: 40px;
  height: 40px;
  margin-inline-end: 12px;
}
.artifact,
.actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.artifact {
  padding-block: 12px;
  border-block: 1px solid var(--mar-workbench-divider);
}
.artifact > a:first-child {
  flex: 1 1 12rem;
  min-width: 0;
  overflow-wrap: anywhere;
}
small {
  display: block;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.preview {
  height: 65dvh;
}
.preview.full {
  height: calc(100dvh - 140px);
}
</style>
