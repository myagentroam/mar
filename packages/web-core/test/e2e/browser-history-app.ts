import { h } from 'vue';
import BrowserClearDialog from '../../src/view/settings/BrowserClearDialog.vue';
import BrowserHistoryDialog from '../../src/view/workbench/BrowserHistoryDialog.vue';
import { createWorkbenchBrowserService } from '../../src/service/workbench-browser-service.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { createTooltipApp } from './tooltip-app.js';
import '../../src/styles.css';

localePreferenceService().setLocale('en-US');
const options = new URLSearchParams(location.search);
const scope = { nodeId: 'history-node', workspaceId: 'history-workspace' };
const profile = { id: '57fd173b-d545-4a6f-823b-945462de9b21', kind: 'live', persistent: true };
const browser = createWorkbenchBrowserService({
  send: () => false,
  connectionId: () => undefined
});
let items = Array.from({ length: 32 }, (_, i) => ({
  url: `https://example.test/${i + 1}`,
  title: i < 30 ? `First page ${i + 1}` : `Second page ${i - 29}`,
  visitedAt: Date.UTC(2026, 0, 15, 12) - i * 60_000
}));
browser.profile = async (_, request) => {
  if (options.get('fail') === request.action) {
    options.delete('fail');
    throw new Error('BROWSER_FAILED');
  }
  if (request.action === 'describe') return { profile };
  if (request.action === 'clear') throw new Error('BROWSER_PROFILE_CHANGED');
  if (request.action === 'history') {
    return {
      items: items.filter((item) => item.title.toLowerCase().includes(request.input.text)),
      capped: false
    };
  }
  if (request.action === 'delete') {
    items = items.filter((item) => !request.input.includes(item.url));
    if (options.has('unknown')) throw new Error('BROWSER_OUTCOME_UNKNOWN');
    return {};
  }
  throw new Error('Unexpected browser profile request');
};

const props = {
  scope,
  scopeLabel: options.get('workspace') ?? 'History workspace',
  expectedLiveId: profile.id,
  browser,
  connected: true
};
createTooltipApp({
  render: () =>
    options.has('clear') ? h(BrowserClearDialog, props) : h(BrowserHistoryDialog, props)
})
  .use(i18n)
  .mount('#app');
