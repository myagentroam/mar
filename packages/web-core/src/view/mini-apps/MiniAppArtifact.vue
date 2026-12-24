<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { computed, inject, ref } from 'vue';
import type { MiniAppArtifactReference } from '@myagentroam/protocol';
import { MarIcon } from '@myagentroam/mar-ui/icons';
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
import { useExtensions } from '../../service/mini-apps/workbench-extensions.js';
const extensions = useExtensions();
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
const main = computed(() => (manifest.value ? !!manifest.value.app : props.artifact.app !== false));
const widget = computed(() => !!(manifest.value?.widget ?? props.artifact.widget));
const extension = computed(() => !!(manifest.value?.extension ?? props.artifact.extension));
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
  surface.value = main.value ? 'standalone' : 'widget';
  identity.value = undefined;
  visible.value = true;
}
async function publish() {
  const app = current.value;
  if (!catalog || !app) return;
  try {
    await catalog.release(app, 'publish');
  } catch (e) {
    showMessage(errorMessage(e), 'error', e);
  }
}
</script>
<template>
  <section class="artifact">
    <component
      :is="main ? 'a' : widget ? 'button' : 'div'"
      class="identity"
      :href="main ? href : undefined"
      target="_blank"
      rel="noopener"
      @click="(main || widget) && open($event)"
      :title="t('miniApps.preview')"
    >
      <MiniAppIcon
        v-if="current && (published || current.canManage)"
        class="artifact-icon"
        :size="44"
        :app="current"
        :snapshot="artifact.snapshotId"
        :label="title"
        ><MarIcon name="mini-apps"
      /></MiniAppIcon>
      <span v-else class="artifact-icon"><MarIcon name="mini-apps" aria-hidden="true" /></span>
      <span class="summary">
        <span class="kind"
          >{{ t('miniApps.title') }} ·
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
          }}</span
        >
        <strong>{{ title }}</strong>
        <span v-if="description" class="description" :title="description">{{ description }}</span>
      </span>
    </component>
    <div class="delivery-actions">
      <MarButton
        v-if="extension"
        link
        :disabled="!extensions?.available.value || !current?.canManage"
        @click="extensions?.previewCard(artifact.appId, artifact.snapshotId, title)"
        >{{ t('miniApps.previewExtension') }}</MarButton
      >
      <span v-if="extension && (!extensions?.available.value || !current?.canManage)">{{
        t('miniApps.previewUnavailable')
      }}</span>
      <MarButton
        v-if="main"
        tag="a"
        link
        icon="external-link"
        :href="href"
        target="_blank"
        rel="noopener"
        >{{ t('miniApps.independent') }}</MarButton
      >
      <template v-if="current && catalog">
        <MarButton
          v-if="draft && !published && current.canManage && !current.organizationId"
          link
          :disabled="catalog.busy.value"
          icon="upload"
          @click="publish"
          >{{ t('miniApps.publish') }}</MarButton
        >
        <MarButton
          v-if="published && current.canShare && main"
          icon="share"
          link
          @click="sharing = true"
          >{{ t('miniApps.share') }}</MarButton
        >
        <MarButton
          v-if="current.published?.app && !published"
          tag="a"
          link
          icon="external-link"
          :href="miniAppUrl(current)"
          target="_blank"
          rel="noopener"
          >{{ t('miniApps.currentRelease') }}</MarButton
        >
        <MiniAppShares v-if="sharing && published" :app="current" @close="sharing = false" />
      </template>
    </div>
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
          v-if="widget && main"
          icon="mini-apps"
          text
          @click="surface = surface === 'widget' ? 'standalone' : 'widget'"
          >{{ t(surface === 'widget' ? 'miniApps.mainView' : 'miniApps.previewWidget') }}</MarButton
        ><MarButton :icon="full ? 'restore' : 'fullscreen'" text @click="full = !full">{{
          t('miniApps.fullscreen')
        }}</MarButton
        ><MarButton
          v-if="main"
          tag="a"
          text
          icon="external-link"
          :href="href"
          target="_blank"
          rel="noopener"
          >{{ t('miniApps.independent') }}</MarButton
        >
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
.artifact,
.actions,
.delivery-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.artifact {
  padding: 12px 16px;
  border: 1px solid var(--mar-conversation-border);
  border-radius: var(--mar-radius-surface);
  background: var(--mar-conversation-surface);
}
.artifact .artifact-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: var(--mar-conversation-process);
  color: var(--mar-reply-emphasis);
  font-size: 1.5rem;
}
.identity {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1 1 15rem;
  min-inline-size: 0;
  color: var(--mar-text-primary);
  text-decoration: none;
}
.summary {
  display: grid;
  min-inline-size: 0;
  gap: 2px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.kind,
.description {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
.description {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.delivery-actions {
  margin-inline-start: auto;
  justify-content: flex-end;
}
.delivery-actions :deep(.mar-ui-button + .mar-ui-button),
.actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}
.identity:is(:hover, :focus-visible) strong {
  color: var(--mar-link-hover);
  text-decoration: underline;
  text-underline-offset: 0.125em;
}
.preview {
  height: 65dvh;
}
.preview.full {
  height: calc(100dvh - 140px);
}
</style>
