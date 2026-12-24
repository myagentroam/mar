<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { useMiniAppCatalog } from '../../service/mini-apps/mini-app-catalog-service.js';
import MiniAppIcon from './MiniAppIcon.vue';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
import { useExtensions } from '../../service/mini-apps/workbench-extensions.js';
const extensions = useExtensions();
const catalog = useMiniAppCatalog();
const apps = computed(() => new Map(catalog.apps.value.map((a) => [a.appId, a])));
const rows = computed(() => extensions?.previews.value.filter((p) => p.source === 'card') ?? []);
const open = ref(false),
  anchor = ref<InstanceType<typeof MarButton>>();
watch(rows, (value) => {
  if (!value.length) open.value = false;
});
function exit(id?: string) {
  extensions?.stopCard(id);
  if (rows.value.length) void nextTick(() => anchor.value?.focus());
}
function stage(id: string) {
  return extensions?.pending(id)
    ? extensions.active(id)
      ? 'switching'
      : 'requesting'
    : (extensions?.status.value.get(id) ?? 'loading');
}
</script>
<template>
  <Teleport to="body"
    ><template v-if="rows.length">
      <div class="preview-edge" aria-hidden="true"></div>
      <div class="preview-bar">
        <MarPopover
          v-model:visible="open"
          :trigger="['hover', 'focus']"
          :hide-after="220"
          placement="bottom-end"
          width="min(18rem, calc(100vw - 24px))"
        >
          <template #reference
            ><div class="preview-controls" tabindex="-1">
              <MarButton
                ref="anchor"
                text
                class="preview-summary"
                :aria-expanded="open"
                @click="open = true"
              >
                <span class="summary-content"
                  ><span class="indicator" aria-hidden="true"></span
                  ><span class="label">{{
                    rows.length === 1
                      ? t('miniApps.previewOne', { name: rows[0]!.name })
                      : t('miniApps.previewCount', { count: rows.length })
                  }}</span
                  ><MarIcon name="chevron-down" aria-hidden="true"
                /></span>
              </MarButton>
              <span class="divider" aria-hidden="true"></span>
              <MarButton text icon="close" @click="exit()">{{
                t(rows.length === 1 ? 'miniApps.exitPreview' : 'miniApps.exitAll')
              }}</MarButton>
            </div></template
          >
          <ul class="preview-items">
            <li v-for="p in rows" :key="p.appId">
              <MiniAppIcon
                v-if="apps.has(p.appId)"
                class="app-icon"
                :app="apps.get(p.appId)!"
                :snapshot="p.snapshotId"
                :label="p.name"
                ><MarIcon name="mini-apps"
              /></MiniAppIcon>
              <div class="details">
                <span class="label"
                  >{{ p.name
                  }}<template v-if="rows.some((r) => r !== p && r.name === p.name)">
                    · {{ p.appId.slice(0, 8) }}</template
                  ></span
                >
                <span class="status"
                  ><span
                    class="indicator"
                    :class="{ active: stage(p.appId) === 'active' }"
                    aria-hidden="true"
                  ></span
                  >{{ t('miniApps.extensionState.' + stage(p.appId)) }}
                  <template v-if="stage(p.appId) === 'switching'"
                    >{{ extensions?.active(p.appId)?.snapshotId.slice(0, 6) }} →
                    {{ p.snapshotId.slice(0, 6) }}</template
                  ></span
                >
              </div>
              <MarButton
                text
                icon="close"
                :aria-label="t('miniApps.exitPreview') + ' ' + p.name"
                @click="exit(p.appId)"
                >{{ t('miniApps.exitPreview') }}</MarButton
              >
            </li>
          </ul>
        </MarPopover>
      </div></template
    ></Teleport
  >
</template>
<style scoped>
.preview-edge {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 1000;
  box-shadow: inset 0 0 0 3px var(--mar-color-warning-accent);
}
.preview-controls {
  display: flex;
  align-items: center;
  gap: 3px;
}
.preview-bar {
  position: fixed;
  z-index: 1001;
  top: calc(env(safe-area-inset-top, 0px) + 8px);
  right: calc(env(safe-area-inset-right, 0px) + 12px);
  display: flex;
  align-items: center;
  gap: 3px;
  background: var(--mar-bg-panel);
  color: var(--mar-text-primary);
  padding: 3px;
  border-radius: var(--mar-radius-surface);
  border: 1px solid var(--mar-border-subtle);
  box-shadow: var(--mar-compact-overlay-shadow);
}
.summary-content,
.status {
  display: flex;
  align-items: center;
  gap: 7px;
}
.summary-content {
  max-width: min(44vw, 18rem);
}
.label {
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
}
.preview-summary[aria-expanded='true'] {
  background: var(--mar-fill-row-hover);
}
.divider {
  height: 1rem;
  border-inline-start: 1px solid var(--mar-border-default);
}
.indicator {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--mar-color-warning-accent);
}
.indicator.active {
  background: var(--mar-color-success-text);
}
.preview-items {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 60dvh;
  overflow: auto;
}
.preview-items li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
}
.preview-items li + li {
  border-top: 1px solid var(--mar-border-subtle);
}
.app-icon {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: var(--mar-radius-control);
  background: var(--mar-bg-subtle);
  display: grid;
  place-items: center;
}
.details {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 3px;
  font-weight: 500;
  color: var(--mar-text-primary);
}
.status {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
  font-weight: 400;
}
</style>
