import { createApp, h, nextTick, ref } from 'vue';
import AuditManagementPage from '../../../ee/web/src/view/settings/AuditManagementPage.vue';
import { i18n } from '../../../ee/web/src/service/locale-preference-service.js';
import '../../../packages/web-core/src/styles.css';

const events = ['audit-A', 'audit-B'].map((id) => ({
  id,
  eventType: 'conversation_input_recorded',
  occurredAt: 1_700_000_000_000,
  result: 'SUCCESS',
  errorCode: null,
  actorUserId: 1,
  actorUsername: id,
  authenticationMethod: 'PASSWORD',
  requestId: null,
  inputMode: 'SEND',
  hasConversationPayload: true
}));
const pending: { id: string; resolve: (value: unknown) => void; reject: (error: Error) => void }[] =
  [];
const listRanges: [string | null, string | null][] = [];
const mounted = ref(true);

declare global {
  interface Window {
    auditDetailFixture: {
      count: () => number;
      listRanges: () => typeof listRanges;
      settle: (index: number, success: boolean, errorCode?: string) => Promise<void>;
      unmount: () => Promise<void>;
    };
  }
}

// Only the request boundary is replaced; the page, dialogs, loading and feedback are real.
window.auditDetailFixture = {
  count: () => pending.length,
  listRanges: () => listRanges,
  async settle(index, success, errorCode) {
    const gate = pending[index]!;
    if (success) {
      gate.resolve({
        ...events.find((event) => event.id === gate.id),
        ...(errorCode ? { result: 'DENIED', errorCode } : {}),
        metadata: { workspaceName: `FixtureWorkspace${'LongIdentifier'.repeat(6)}` },
        conversationPayload: {
          conversationTitle: gate.id,
          userMessage: `Payload ${gate.id} request ${index}`
        }
      });
    } else gate.reject(new Error(`Failure ${gate.id} request ${index}`));
    await nextTick();
    await nextTick();
  },
  async unmount() {
    mounted.value = false;
    await nextTick();
  }
};
const request = async <T>(path: string): Promise<T> => {
  if (path.includes('?')) {
    const params = new URL(path, location.origin).searchParams;
    listRanges.push([params.get('from'), params.get('to')]);
    return { events, total: events.length, page: 1, pageSize: 20, hasMore: false } as T;
  }
  return new Promise<T>((resolve, reject) => {
    pending.push({
      id: decodeURIComponent(path.split('/').at(-1)!),
      resolve: (value) => resolve(value as T),
      reject
    });
  });
};

i18n.global.locale.value = 'en-US';
if (new URLSearchParams(location.search).get('theme') === 'dark') {
  document.documentElement.classList.add('dark', 'console-ui');
  document.documentElement.dataset.theme = 'dark';
}
createApp({ render: () => (mounted.value ? h(AuditManagementPage, { request }) : null) })
  .use(i18n)
  .mount('#app');
