import { h } from 'vue';
import { createTooltipApp } from './tooltip-app.js';
import '../../src/styles.css';
import { i18n } from '../../src/service/locale-preference-service.js';
import ConnectorOverrides from '../../src/view/settings/ConnectorOverrides.vue';

const query = new URLSearchParams(location.search);
i18n.global.locale.value = query.get('locale') === 'en-US' ? 'en-US' : 'zh-CN';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error?.message ?? `HTTP_${response.status}`);
  return body as T;
}

createTooltipApp({
  render: () =>
    h(ConnectorOverrides, {
      request,
      target: { nodeId: 'node-1', ...(query.has('workspace') ? { workspaceId: 'ws-1' } : {}) },
      active: true,
      writable: true
    })
})
  .use(i18n)
  .mount('#app');
