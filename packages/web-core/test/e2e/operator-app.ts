import { createApp, h, provide, ref } from 'vue';
import '../../src/styles.css';

import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { createWorkbenchHttpService } from '../../src/service/workbench-http-service.js';
import {
  createMiniAppCatalogService,
  MINI_APP_CATALOG
} from '../../src/service/mini-apps/mini-app-catalog-service.js';
import { installExtensions } from '../../src/service/mini-apps/workbench-extensions.js';
import { installOperator } from '../../src/service/operator/workbench-operator.js';
import OperatorMenuItem from '../../src/view/workbench/OperatorMenuItem.vue';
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
    provide(MINI_APP_CATALOG, catalog);
    const live = ref<string | undefined>('fixture');
    const connection = () => live.value;
    const account = ref(new URLSearchParams(location.search).get('account') ?? '1');
    const extensions = installExtensions(
      catalog,
      account,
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
          workspace: 'example'
        },
        ...(location.search === '?chat'
          ? [
              {
                target: { nodeId: 'test', conversationId: 'synthetic-chat-id' },
                title: 'Example chat'
              }
            ]
          : [])
      ]),
      account
    );
    Object.assign(window, {
      dispatchOperator: operator.handle,
      switchAwayAndBack: () => {
        const original = operator.targets.value;
        operator.targets.value = original.slice(1);
        operator.targets.value = original;
      },
      connectOperator: (id?: string) => {
        live.value = id;
      },
      previewCard: extensions.previewCard
    });
    return () =>
      h(
        'main',
        {
          class: 'console-shell',
          'data-bound':
            operator.bound.value
              .map((entry) => entry.choice.title)
              .sort()
              .join('|') || undefined,
          style: 'height:100vh'
        },
        [
          h('button', { id: 'sample' }, 'Example'),
          ...operator.targets.value.map((choice) =>
            h('button', { onClick: () => operator.enable(choice) }, choice.title)
          ),
          ...operator.targets.value
            .filter(operator.has)
            .map(({ target, title }) =>
              h('div', { class: 'authorized-target', role: 'menu' }, [
                h('strong', title),
                h(OperatorMenuItem, { target })
              ])
            ),
          h(ExtensionPreviewBar)
        ]
      );
  }
})
  .use(i18n)
  .mount('#app');
