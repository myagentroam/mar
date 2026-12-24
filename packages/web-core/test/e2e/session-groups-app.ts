import { createTooltipApp } from './tooltip-app.js';
import '../../src/styles.css';
import Fixture from './session-groups-fixture.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';

const params = new URL(location.href).searchParams;
localePreferenceService().setLocale(params.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US');
const themes = themePreferenceService();
if (params.get('theme') === 'custom') {
  themes.setTheme('daylight');
  const root = document.documentElement.style;
  root.setProperty('--mar-ui-fill-selection', '#dfe5d1');
  root.setProperty('--mar-ui-color-success', '#236d49');
  root.setProperty('--mar-color-success-text', '#175836');
} else themes.setTheme(params.get('theme') === 'daylight' ? 'daylight' : 'dark');
createTooltipApp(Fixture).use(i18n).mount('#app');
