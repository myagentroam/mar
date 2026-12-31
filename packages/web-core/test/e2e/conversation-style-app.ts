import { createTooltipApp as createApp } from './tooltip-app.js';
import { createApp as createShellApp } from 'vue';
import '../../src/styles.css';
import ConversationStyleFixture from './conversation-style-fixture.vue';
import ConversationScrollFixture from './conversation-scroll-fixture.vue';
import ConversationEmptyFixture from './conversation-empty-fixture.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import { connectConsoleFocusIndication } from '../../src/service/console-focus-indication.js';
import App from '../../src/App.vue';
import { tooltipPlugin } from '../../src/directive/tooltip.js';

const query = new URL(location.href).searchParams;
if (query.get('fencePreview') === '1') {
  createShellApp(App, {
    workbench: ConversationStyleFixture,
    filePreview: ConversationStyleFixture
  })
    .use(tooltipPlugin)
    .use(i18n)
    .mount('#app');
} else {
  connectConsoleFocusIndication(document);
  localePreferenceService().setLocale('en-US');
  themePreferenceService().setTheme(query.get('theme') === 'daylight' ? 'daylight' : 'dark');
  createApp(
    query.has('empty-layout')
      ? ConversationEmptyFixture
      : query.has('cached-scroll')
        ? ConversationScrollFixture
        : ConversationStyleFixture
  )
    .use(i18n)
    .mount('#app');
}
