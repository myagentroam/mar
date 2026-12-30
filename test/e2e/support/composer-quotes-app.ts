import { createTooltipApp } from '../../../packages/web-core/test/e2e/tooltip-app.js';
import '../../../packages/web-core/src/styles.css';
import Fixture from './composer-quotes-fixture.vue';
import { consoleKeyboardShortcutService } from '../../../packages/web-core/src/service/console-keyboard-shortcut-service.js';
import { localePreferenceService } from '../../../packages/web-core/src/service/locale-preference-service.js';
import { themePreferenceService } from '../../../packages/web-core/src/service/theme-preference-service.js';
themePreferenceService().setTheme(
  new URL(location.href).searchParams.get('theme') === 'daylight' ? 'daylight' : 'dark'
);
localePreferenceService().setLocale(
  new URL(location.href).searchParams.get('lang') === 'zh-CN' ? 'zh-CN' : 'en-US'
);
// This fixture mounts the preview without App.vue; exercise the same capture-phase shortcut dispatch.
document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
createTooltipApp(Fixture).mount('#app');
