import { defineComponent, h, onBeforeUnmount, onMounted, ref } from 'vue';
import { createTooltipApp } from './tooltip-app.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import type { Session } from '../../src/model/workbench.js';
import Header from '../../src/view/conversation/ConversationHeader.vue';
import CollaborationButton from '../../src/view/workspace/WorkspaceCollaborationButton.vue';
import '../../src/styles.css';

const query = new URLSearchParams(location.search);
localePreferenceService().setLocale(query.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US');
themePreferenceService().setTheme(query.get('theme') === 'dark' ? 'dark' : 'daylight');
const session = {
  id: query.has('long-id') ? 'session-'.repeat(40) : 'child',
  externalSessionId: 'child',
  runner: 'mar-agent',
  sessionGroup: 'CHILD'
} as Session;
const title =
  query.get('title') ??
  (query.has('long-title')
    ? 'Review BMP compatibility changes and lifecycle edge cases '.repeat(8).trim()
    : 'Review BMP compatibility changes and lifecycle edge cases');
createTooltipApp(
  defineComponent({
    setup() {
      const selected = ref('');
      onMounted(() =>
        document.addEventListener('keydown', consoleKeyboardShortcutService.handle, {
          capture: true
        })
      );
      onBeforeUnmount(() =>
        document.removeEventListener('keydown', consoleKeyboardShortcutService.handle, {
          capture: true
        })
      );
      return () =>
        h('main', { style: 'padding: 16px' }, [
          h(
            Header,
            {
              session,
              runner: 'mar-agent',
              filesReady: false,
              terminalReady: false,
              contentSearchReady: false,
              runnerIcon: () => '',
              sessionTitle: () => title
            },
            {
              collaboration: () =>
                h(CollaborationButton, {
                  sessionId: session.id,
                  open: false,
                  status: 'ready',
                  summary: query.has('activity')
                    ? {
                        anchorSessionId: session.id,
                        descendantCount: 3,
                        activeCount: 2,
                        runningCount: 1,
                        sleepingCount: 1,
                        hasRunningCollaborators: true,
                        hasActiveDescendants: true
                      }
                    : undefined,
                  onShow: (id: string) => {
                    selected.value = id;
                  }
                })
            }
          ),
          h('output', { 'data-testid': 'selected' }, selected.value),
          query.has('confirmation')
            ? h(
                'button',
                {
                  'data-testid': 'show-confirmation',
                  onClick: () => {
                    void MarMessageBox.confirm('Fixture confirmation', 'Confirmation').catch(
                      () => undefined
                    );
                  }
                },
                'Show confirmation'
              )
            : null
        ]);
    }
  })
)
  .use(i18n)
  .mount('#app');
