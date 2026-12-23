<script setup lang="ts">
import { miniAppLoginPath } from '../../service/mini-apps/mini-app-navigation.js';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import { onMounted, onBeforeUnmount, ref } from 'vue';
import { translate as t } from '../../service/locale-preference-service.js';
import { readCsrfToken, USER_CSRF_STORAGE_KEY } from '../../service/csrf-token-storage.js';
import { createWorkbenchHttpService } from '../../service/workbench-http-service.js';
import {
  consumeMiniAppPreviewToken,
  requestMiniAppPreview,
  openMiniAppRuntime
} from '../../service/mini-apps/mini-app-runtime-client.js';
const props = defineProps<{
  appId: string;
  preview: boolean;
  snapshotId?: string | undefined;
  embedded?: 'standalone' | 'widget';
  shareId?: string | undefined;
}>();
const emit = defineEmits<{
  dismiss: [];
  identity: [value: { name: string; icon: string | undefined }];
}>();
const heading = ref<{ name: string; icon: string | undefined }>();
const installHelp = ref(false);
let installEvent: (Event & { prompt: () => Promise<unknown> }) | undefined;
function offer(event: Event) {
  event.preventDefault();
  installEvent = event as typeof installEvent;
}
async function install() {
  const event = installEvent;
  installEvent = undefined;
  if (!event) {
    installHelp.value = true;
    return;
  }
  try {
    await event.prompt();
  } catch {
    installHelp.value = true;
  }
}
if (!props.preview && !props.shareId) window.addEventListener('beforeinstallprompt', offer);
let preview = props.preview && !props.embedded ? consumeMiniAppPreviewToken() : undefined;
const publicLink = !!props.shareId && new URLSearchParams(location.search).get('public') === '1';
const password = ref(''),
  locked = ref(!!props.shareId && !publicLink);
const target = ref<HTMLElement>();
const size = ref<{ width: string; height: string }>();
const loading = ref(!props.shareId),
  failed = ref(false),
  warning = ref(false);
let disposed = false;
let active: Awaited<ReturnType<typeof openMiniAppRuntime>> | undefined;
const http = createWorkbenchHttpService({
  csrfToken: ref(readCsrfToken()),
  csrfStorageKey: USER_CSRF_STORAGE_KEY,
  onUnauthenticated: () => {
    if (!disposed && !props.shareId && !props.embedded && !preview)
      location.replace(miniAppLoginPath(props.appId, props.snapshotId));
    failed.value = true;
  }
});
onMounted(() => {
  if (!locked.value) void enter();
});
async function enter() {
  if (active || (props.shareId && loading.value)) return;
  loading.value = true;
  failed.value = false;
  try {
    if (props.preview && !preview) {
      const url = await requestMiniAppPreview(
        http,
        props.appId,
        props.snapshotId!,
        props.embedded ?? 'standalone'
      );
      preview = new URL(url, location.origin).hash.slice('#preview='.length);
      if (!preview) throw Error('APP_PREVIEW_INVALID');
    }
    if (disposed) return;
    const title = t('miniApps.title');
    active = await openMiniAppRuntime(http, target.value!, {
      appId: props.appId,
      embedded: !!props.embedded,
      dismiss() {
        if (props.embedded && !disposed) emit('dismiss');
      },
      share: props.shareId
        ? { shareId: props.shareId, password: publicLink ? undefined : password.value }
        : undefined,
      preview,
      surface: 'standalone',
      title,
      hash: props.embedded ? '' : location.hash,
      onFailure(code) {
        if (code === 'LOCAL_WRITE_FAILED') warning.value = true;
        else failed.value = true;
      }
    });
    if (disposed) {
      active.revoke();
      return;
    }
    password.value = '';
    locked.value = false;
    if (active.surface === 'widget')
      size.value = {
        width: (active.manifest.widget?.width ?? 464) + 'px',
        height: (active.manifest.widget?.height ?? 320) + 'px'
      };
    const name = active.manifest.name ?? active.manifest.shortName ?? title;
    if (props.embedded) emit('identity', { name, icon: active.icon });
    else {
      document.title = name;
      if (props.preview) heading.value = { name, icon: active.icon };
      if (active.icon) {
        for (const link of document.querySelectorAll<HTMLLinkElement>(
          'link[rel="icon"], link[rel="apple-touch-icon"]'
        )) {
          link.href = active.icon;
          link.sizes.value = '180x180';
        }
      }
    }
  } catch {
    failed.value = true;
  } finally {
    loading.value = false;
  }
}
onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener('beforeinstallprompt', offer);
  if (active) void active.close();
  http.invalidateAuthentication();
});
</script>
<template>
  <main class="mini-app-page" :class="{ embedded: !!embedded }">
    <form v-if="locked" class="share-entry" @submit.prevent="enter">
      <h1>{{ t('miniApps.shared') }}</h1>
      <label
        >{{ t('miniApps.passcode')
        }}<MarInput
          v-model="password"
          type="password"
          inputmode="numeric"
          autocomplete="off"
          maxlength="6"
      /></label>
      <p v-if="failed" role="alert">{{ t('miniApps.accessDenied') }}</p>
      <MarButton native-type="submit" type="primary" :disabled="loading || password.length !== 6">{{
        t('miniApps.enter')
      }}</MarButton>
    </form>
    <div v-else-if="loading" role="status">{{ t('miniApps.loading') }}</div>
    <div v-else-if="failed" role="alert">
      {{ t(preview || props.preview ? 'miniApps.expired' : 'miniApps.unavailable') }}
      <a href="/console">{{ t('miniApps.home') }}</a>
    </div>
    <div v-else-if="preview" role="status" class="preview-heading">
      <img v-if="heading?.icon" :src="heading.icon" width="24" height="24" alt="" />
      <strong v-if="heading">{{ heading.name }}</strong>
      <span>{{ t('miniApps.draft') }}</span>
    </div>
    <details
      v-if="!loading && !failed && !preview && !props.preview && !props.shareId"
      class="install"
    >
      <summary>{{ t('miniApps.install') }}</summary>
      <button type="button" @click="install">{{ t('miniApps.installDevice') }}</button>
      <p v-if="installHelp">{{ t('miniApps.installHelp') }}</p>
    </details>
    <div v-if="warning" role="alert">{{ t('miniApps.draftFailed') }}</div>
    <div
      v-show="!failed && !locked"
      ref="target"
      class="mini-app-document"
      :class="{ widget: !!size }"
      :style="size"
    />
  </main>
</template>
<style scoped>
.share-entry {
  display: grid;
  gap: 16px;
  width: min(22rem, 90%);
  margin: auto;
}
.share-entry h1 {
  font-size: 1.25rem;
}
.preview-heading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
  overflow-wrap: anywhere;
}
.preview-heading img {
  border-radius: 22%;
}
.install {
  padding: 4px 12px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-sm);
}
.install summary {
  cursor: pointer;
}
.mini-app-page {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  overflow: hidden;
}
.mini-app-page.embedded {
  height: 100%;
}
.mini-app-page > [role] {
  padding: 12px 16px;
  text-align: center;
}
.mini-app-document {
  flex: 1;
  min-height: 0;
}
.mini-app-document.widget {
  flex: none;
  margin: auto;
  max-width: 100%;
  max-height: calc(100dvh - 64px);
  overflow: hidden;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-surface);
}
.mini-app-document :deep(iframe) {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
}
</style>
