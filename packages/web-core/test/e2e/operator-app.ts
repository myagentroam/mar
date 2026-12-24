import { createApp, h, ref } from 'vue';
import '../../src/styles.css';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { createWorkbenchHttpService } from '../../src/service/workbench-http-service.js';
import { createMiniAppCatalogService } from '../../src/service/mini-apps/mini-app-catalog-service.js';
import { installExtensions } from '../../src/service/mini-apps/workbench-extensions.js';
import { installOperator } from '../../src/service/operator/workbench-operator.js';
import DeveloperSettings from '../../src/view/settings/DeveloperSettings.vue';
import OperatorStatus from '../../src/view/workbench/OperatorStatus.vue';
import ExtensionPreviewBar from '../../src/view/mini-apps/ExtensionPreviewBar.vue';
localePreferenceService().setLocale('en-US');
createApp({
  setup() {
    const http = createWorkbenchHttpService({
      csrfToken: ref('fixture'),
      csrfStorageKey: 'test',
      onUnauthenticated: () => {}
    });
    const catalog = createMiniAppCatalogService(http);
    const connection = () => 'fixture';
    const extensions = installExtensions(
      catalog,
      ref('1'),
      connection,
      ref({ page: 'work', locale: 'en-US', theme: 'dark', sessionId: 'sample' }),
      () => {}
    );
    const operator = installOperator(
      http,
      extensions,
      connection,
      ref([
        {
          target: { nodeId: 'test', workspaceId: 'example', sessionId: 'sample' },
          title: 'Example session',
          context: 'Work · example'
        },
        ...(location.search === '?chat'
          ? [
              {
                target: { nodeId: 'test', conversationId: 'synthetic-chat-id' },
                title: 'Example chat',
                context: 'Chat'
              }
            ]
          : [])
      ])
    );
    Object.assign(window, {
      dispatchOperator: operator.handle,
      previewCard: extensions.previewCard
    });
    return () =>
      h('main', { class: 'console-shell', style: 'height:100vh' }, [
        h('button', { id: 'sample' }, 'Example'),
        h(DeveloperSettings),
        h(OperatorStatus),
        h(ExtensionPreviewBar)
      ]);
  }
})
  .use(i18n)
  .mount('#app');
