<script setup lang="ts">
import { themePreferenceService } from './service/theme-preference-service.js';
import { MarMessageBox } from './service/message-box-service.js';
import { clearMessages } from './service/message-feedback-service.js';
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  onMounted,
  provide,
  type Component
} from 'vue';
import { DOCUMENTATION_AVAILABLE_KEY } from './service/documentation-availability.js';
import marEn from '@myagentroam/mar-ui/locale/en';
import marZhCn from '@myagentroam/mar-ui/locale/zh-cn';
import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import { localePreferenceService } from './service/locale-preference-service.js';
import { connectConsoleFocusIndication } from './service/console-focus-indication.js';
import { consoleKeyboardShortcutService } from './service/console-keyboard-shortcut-service.js';
import SharedTooltipHost from './view/overlays/SharedTooltipHost.vue';
const MiniAppPage = defineAsyncComponent(() => import('./view/mini-apps/MiniAppPage.vue'));
const miniApp = /^[/]apps[/]([a-f0-9-]{36})(?:[/](snapshots|shares)[/]([a-f0-9-]{36}))?[/]?$/u.exec(
  location.pathname
);
const SessionSharePage = defineAsyncComponent(
  () => import('./view/conversation/SessionSharePage.vue')
);
const RemoteDesktopPage = defineAsyncComponent(
  () => import('./view/remote-desktop/RemoteDesktopPage.vue')
);
const StandaloneFencePreviewPage = defineAsyncComponent(
  () => import('./view/conversation/StandaloneFencePreviewPage.vue')
);

const props = defineProps<{
  readonly documentationAvailable?: boolean;
  readonly workbench: Component;
  readonly filePreview: Component;
}>();

provide(DOCUMENTATION_AVAILABLE_KEY, props.documentationAvailable ?? true);

const query = new URLSearchParams(location.search);
const remoteDesktopNode = query.get('remoteDesktop') === '1' ? query.get('nodeId') : null;
const standaloneDesktop =
  remoteDesktopNode !== null && remoteDesktopNode.length > 0 && remoteDesktopNode.length <= 512;
const shareId = /^[/]share[/]([A-Za-z0-9_-]{1,128})$/u.exec(location.pathname)?.[1];
const standaloneFencePreview =
  location.pathname === '/console' && query.get('fencePreview') === '1';
const renderedFilePreview =
  query.get('markdownPreview') === '1' || query.get('htmlPreview') === '1';
const standaloneFilePreview =
  query.get('standaloneFile') === '1' &&
  (renderedFilePreview || query.get('source') === 'conversation');
document.documentElement.classList.toggle('console-ui', true);
themePreferenceService();
const localeService = localePreferenceService();
const marLocales = { 'zh-CN': marZhCn, 'en-US': marEn } as const;
provide(
  marUiLocaleKey,
  computed(() => marLocales[localeService.locale.value])
);

function revealApplication(): void {
  const splash = document.getElementById('mar-bootstrap');
  if (splash && !splash.hasAttribute('data-await-palette')) splash.remove();
}

let disconnectFocusIndication: () => void;
onMounted(() => {
  disconnectFocusIndication = connectConsoleFocusIndication(document);
  if (location.pathname === '/' || location.pathname === '/index.html')
    window.history.replaceState(
      window.history.state,
      '',
      `/console${location.search}${location.hash}`
    );
  // Context menus belong to the local work surface, never the application shell.
  if (!miniApp && !standaloneDesktop && !standaloneFencePreview)
    document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
});
onBeforeUnmount(() => {
  disconnectFocusIndication();
  MarMessageBox.close();
  clearMessages();
  document.removeEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
});
</script>

<template>
  <SharedTooltipHost />
  <Suspense @resolve="revealApplication">
    <MiniAppPage
      v-if="miniApp"
      :app-id="miniApp[1]!"
      :preview="miniApp[2] === 'snapshots'"
      :snapshot-id="miniApp[2] === 'snapshots' ? miniApp[3] : undefined"
      :share-id="miniApp[2] === 'shares' ? miniApp[3] : undefined"
    />
    <SessionSharePage v-else-if="shareId" :share-id="shareId" />
    <RemoteDesktopPage v-else-if="standaloneDesktop" :node-id="remoteDesktopNode!" />
    <StandaloneFencePreviewPage v-else-if="standaloneFencePreview" />
    <component :is="filePreview" v-else-if="standaloneFilePreview" />
    <component :is="workbench" v-else />
  </Suspense>
</template>
