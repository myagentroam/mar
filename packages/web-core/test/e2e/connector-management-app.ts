import { apiErrorFromResponse } from '../../src/util/api-error.js';
import { createApp } from 'vue';
import '../../src/styles.css';
import { i18n } from '../../src/service/locale-preference-service.js';
import UserApiKeys from '../../src/view/settings/UserApiKeys.vue';
import ConnectorManagement from '../../src/view/settings/ConnectorManagement.vue';

const query = new URLSearchParams(location.search);
i18n.global.locale.value = query.get('locale') === 'en-US' ? 'en-US' : 'zh-CN';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = await response.json();
  if (!response.ok) throw apiErrorFromResponse(body, response.status);
  return body as T;
}

const app = query.has('keys')
  ? createApp(UserApiKeys, { request })
  : createApp(ConnectorManagement, {
      request,
      writable: true,
      organizationScope: query.has('organization')
    });
app.use(i18n).mount('#app');
