import { readBrowserRecords } from '@myagentroam/protocol/browser-stream';
import { computed, defineComponent, h, nextTick, ref, shallowRef } from 'vue';
import type {
  BrowserAttachmentMessage,
  BrowserBookmark,
  BrowserContextOptions,
  BrowserPageInput,
  BrowserPickOperation,
  BrowserPickResult,
  BrowserTabSnapshot,
  ComposerReference
} from '@myagentroam/protocol';
import WorkspaceNodeBrowser from '../../src/view/workbench/WorkspaceNodeBrowser.vue';
import type { ComposerQuoteTarget } from '../../src/model/composer-quote.js';
import { createWorkbenchBrowserService } from '../../src/service/workbench-browser-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { createTooltipApp } from './tooltip-app.js';
import { appendComposerQuote } from '../../src/util/composer-quote.js';
import '../../src/styles.css';

declare const fixtureInput: (action: BrowserPageInput) => Promise<void>;
declare const fixtureCopy: () => Promise<string>;
declare const fixturePick: (operation: BrowserPickOperation) => Promise<BrowserPickResult>;
declare const fixtureContext: (
  id: string,
  point?: { x: number; y: number }
) => Promise<BrowserContextOptions | undefined>;
declare const fixturePaste: (
  message: Extract<BrowserAttachmentMessage, { type: 'context.paste' }>
) => Promise<void>;

const fixtureOptions = new URLSearchParams(location.search);
localePreferenceService().setLocale(fixtureOptions.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US');
document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
const scope = { nodeId: 'test-node', workspaceId: 'test-workspace' };
const browser = createWorkbenchBrowserService({
  send: () => false,
  connectionId: () => undefined
});
browser.snapshot.value = { tabs: [], viewVersion: 1 };
if (fixtureOptions.has('audio')) {
  document.addEventListener('fixture-audio', async (event) => {
    const wire = Uint8Array.from((event as CustomEvent<number[]>).detail);
    async function* stream() {
      yield wire;
    }
    for await (const record of readBrowserRecords(stream())) {
      if (typeof record === 'object' && 'type' in record && record.type === 'opus')
        browser.audio.receive('blank', record.data);
    }
  });
}
const picker = fixtureOptions.has('pick');
const blankTab = fixtureOptions.has('blank-tab');
const modeTest = fixtureOptions.has('mode');
if (modeTest) browser.browserId = () => 'mode-test';
if (modeTest || fixtureOptions.has('zoom') || picker || blankTab) {
  browser.snapshot.value = {
    viewVersion: 1,
    tabControls: { zoom: 100, reopen: false, ...(modeTest && { pageMode: 'desktop' as const }) },
    activeId: 'page',
    tabs: [
      {
        id: 'page',
        url: 'https://example.test/',
        title: 'Example page',
        loading: false,
        canGoBack: false,
        canGoForward: false
      },
      ...(blankTab
        ? [
            {
              id: 'blank',
              url: 'about:blank',
              title: 'Blank',
              loading: false,
              canGoBack: false,
              canGoForward: false
            }
          ]
        : [])
    ]
  };
}
if (fixtureOptions.has('close-pages')) {
  browser.snapshot.value = {
    activeId: 'first',
    viewVersion: 1,
    tabs: ['first', 'last'].map((id) => ({
      id,
      title: id,
      url: `https://example.test/${id}`,
      loading: false,
      canGoBack: false,
      canGoForward: false
    }))
  };
  document.addEventListener('fixture-close-page', () => {
    const current = browser.snapshot.value;
    if (!current) return;
    const tabs = current.tabs.filter(({ id }) => id !== document.body.dataset.closePage);
    const activeId = tabs[0]?.id;
    browser.snapshot.value = {
      tabs,
      ...(activeId === undefined ? {} : { activeId }),
      viewVersion: current.viewVersion + 1
    };
  });
}
browser.status.value = location.search.includes('offline') ? 'failed' : 'ready';
const viewportSize = { width: 800, height: 600 };
browser.frame.value = { viewVersion: 1, ...viewportSize, raster: viewportSize };
document.addEventListener('fixture-raster-change', () => {
  const frame = browser.frame.value;
  if (frame) browser.frame.value = { ...frame, raster: { width: 640, height: 480 } };
});
browser.path.value = 'relay';
const ended = fixtureOptions.has('ended');
const reconnect =
  ended || fixtureOptions.has('expired-reconnect') || fixtureOptions.has('live-reconnect');
const previousReconnectTab = {
  id: 'previous-tab',
  title: 'Previous page',
  url: 'https://example.test/previous',
  loading: false,
  canGoBack: false,
  canGoForward: false
};
const previousReconnectTabs = [
  previousReconnectTab,
  { ...previousReconnectTab, id: 'unavailable-tab', title: '', url: '' },
  {
    ...previousReconnectTab,
    id: 'long-address-tab',
    title: 'Long address',
    url: `https://example.test/archive?padding=${'a'.repeat(1600)}&chapter=kept#section`
  }
];
let attemptedResume = false;
browser.show = async (_scope, _capability, _canvas, action) => {
  if (!reconnect) return;
  if (action.action === 'resume') {
    if (attemptedResume) browser.error.value = 'BROWSER_SESSION_ENDED';
    else {
      browser.status.value = 'ready';
      browser.snapshot.value = {
        activeId: previousReconnectTab.id,
        tabs: fixtureOptions.has('no-recent')
          ? [{ ...previousReconnectTab, url: 'about:blank' }]
          : previousReconnectTabs,
        viewVersion: 1
      };
      browser.snapshot.value = undefined;
      browser.status.value = 'failed';
      browser.error.value = ended ? 'BROWSER_SESSION_ENDED' : 'BROWSER_DISCONNECTED';
    }
    attemptedResume = true;
    return;
  }
  if (action.action === 'open' && action.preserveLogin) {
    document.body.dataset.reconnectOpens = String(
      Number(document.body.dataset.reconnectOpens ?? '0') + 1
    );
    const live = fixtureOptions.has('live-reconnect');
    if (!live) browser.browserId = () => 'replacement-browser';
    browser.snapshot.value = {
      activeId: live ? previousReconnectTab.id : 'replacement-tab',
      tabs: live
        ? previousReconnectTabs
        : [
            {
              id: 'replacement-tab',
              title: '',
              url: 'about:blank',
              loading: false,
              canGoBack: false,
              canGoForward: false
            }
          ],
      tabControls: { reopen: false, zoom: 100 },
      viewVersion: 1
    };
    browser.error.value = undefined;
    browser.status.value = 'ready';
  }
};
if (reconnect) {
  browser.status.value = 'connecting';
  browser.browserId = () => 'old-browser';
}
const requested = ref<{ url: string }>();
const quoteDraft = shallowRef({ sessionId: 'first' });
const references = shallowRef<readonly ComposerReference[]>([]);
const quoteTarget = computed<ComposerQuoteTarget>(() => {
  const draft = quoteDraft.value;
  return {
    capture: () => (quote) => {
      if (draft !== quoteDraft.value) return false;
      references.value = appendComposerQuote(references.value, quote, '');
      document.body.dataset.quotes = JSON.stringify(references.value);
      return true;
    }
  };
});
document.addEventListener('fixture-switch-quote-draft', () => {
  quoteDraft.value = { sessionId: 'second' };
});
if (picker) browser.pickElement = (_tab, _view, operation) => fixturePick(operation);
document.addEventListener('fixture-agent-activity', () => {
  browser.snapshot.value = { tabs: [], viewVersion: 1, agentActive: true };
});
document.addEventListener('fixture-browser-snapshot', (event) => {
  browser.snapshot.value = (event as CustomEvent<BrowserTabSnapshot>).detail;
});
document.addEventListener('fixture-open-page', () => {
  requested.value = { url: 'https://example.test/' };
});
browser.upload = async (id, files) => {
  document.body.dataset.fileSelection = JSON.stringify({
    id,
    names: files?.map((file) => file.name)
  });
  browser.uploadProgress.value = files
    ? { sent: 0, total: files.reduce((sum, file) => sum + file.size, 0) }
    : undefined;
  browser.uploadStatus.value = files ? 'sending' : 'canceling';
};
document.addEventListener('fixture-upload-offset', (event) => {
  const progress = browser.uploadProgress.value;
  if (!progress) return;
  const sent = (event as CustomEvent<number>).detail;
  browser.uploadProgress.value = { ...progress, sent };
  if (sent === progress.total) browser.uploadStatus.value = 'finishing';
});
browser.copySelection = () => fixtureCopy();
browser.queryContextMenu = async (viewVersion, point) => {
  const id = crypto.randomUUID();
  const options = await fixtureContext(id, point);
  // The real attachment publishes a fresh frame object during menu resolution.
  if (browser.frame.value?.viewVersion === viewVersion)
    browser.frame.value = { ...browser.frame.value };
  return options && { ...options, id, viewVersion };
};
declare function fixtureBookmarks(message: BrowserAttachmentMessage): Promise<void>;
if (fixtureOptions.has('bookmarks')) {
  document.addEventListener('fixture-bookmarks', (event) => {
    browser.bookmarks.value = (event as CustomEvent<BrowserBookmark[]>).detail;
  });
  void fixtureBookmarks({ type: 'bookmarks.observe' });
}
browser.send = (message) => {
  if (message.type === 'bookmark.add' || message.type === 'bookmark.remove')
    void fixtureBookmarks(message);
  if (message.type === 'tab.restore')
    document.body.dataset.restoredAddresses = JSON.stringify(message.addresses);
  if (message.type === 'navigate') document.body.dataset.navigated = message.address;
  if (message.type === 'input') void fixtureInput(message.action);
  if (message.type === 'tab.open') document.body.dataset.opened = message.address;
  if (message.type === 'tab.close') document.body.dataset.closePage = message.tabId;
  if (message.type === 'tab.select' && blankTab && browser.snapshot.value)
    browser.snapshot.value = { ...browser.snapshot.value, activeId: message.tabId };
  if (message.type === 'context.paste') void fixturePaste(message);
  if (message.type === 'page.mode' && browser.snapshot.value?.tabControls) {
    const snapshot = browser.snapshot.value;
    browser.snapshot.value = {
      ...snapshot,
      tabControls: { ...snapshot.tabControls!, pageMode: message.mode }
    };
  }
  if (message.type === 'page.zoom') {
    const snapshot = browser.snapshot.value;
    const current = snapshot?.tabControls;
    if (snapshot && current && snapshot.viewVersion === message.viewVersion) {
      const levels = [50, 67, 80, 90, 100, 110, 125, 150, 175, 200];
      const step = levels.indexOf(current.zoom) + (message.direction === 'in' ? 1 : -1);
      const zoom = message.direction === 'reset' ? 100 : (levels[step] ?? current.zoom);
      browser.snapshot.value = { ...snapshot, tabControls: { ...current, zoom } };
    }
  }
  return true;
};
const version = ref(1);
document.addEventListener('fixture-snapshot-ahead', () => {
  browser.snapshot.value = { tabs: [], viewVersion: version.value + 1 };
});
document.addEventListener('fixture-view-change', () => {
  version.value++;
  browser.snapshot.value = {
    tabs: [],
    viewVersion: version.value
  };
  browser.frame.value = { viewVersion: version.value, ...viewportSize, raster: viewportSize };
});
const nativeTouch = !location.search.includes('legacy');
createTooltipApp(
  defineComponent({
    setup: () => () =>
      h(WorkspaceNodeBrowser, {
        scope,
        browser,
        requested: requested.value,
        onClosed: () => {
          document.body.dataset.browserClosed = 'true';
        },
        onConsumed: () => {
          requested.value = undefined;
          document.body.dataset.consumed = 'true';
        },
        connected: modeTest || reconnect || picker,
        ...(picker && { quoteTarget: quoteTarget.value }),
        ...(reconnect && { restoreId: 'old-browser' }),
        capability: {
          apiVersion: 1,
          nodeGeneration: 'fixture',
          ice: false,
          tabControls: modeTest || reconnect,
          find: modeTest,
          ...(modeTest && { pageMode: true }),
          nativeTouch,
          elementPick: picker,
          contextMenu: !location.search.includes('legacy')
        }
      })
  })
)
  .use(i18n)
  .mount('#app');
await nextTick();
const canvas = document.querySelector('canvas')!;
canvas.width = 800;
canvas.height = 600;
