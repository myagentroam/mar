import { createApp, defineComponent, h } from 'vue';
import App from '../../src/App.vue';
import { i18n } from '../../src/service/locale-preference-service.js';
import { tooltipPlugin } from '../../src/directive/tooltip.js';
import RFB from '@novnc/novnc';
import '../../src/styles.css';

// Hold a real noVNC firstframe event without changing listener identity.
if (new URLSearchParams(window.location.search).has('holdFrame')) {
  const dispatch = RFB.prototype.dispatchEvent;
  RFB.prototype.dispatchEvent = function (event) {
    if (event.type !== 'firstframe') return dispatch.call(this, event);
    (window as Window & { releaseLateFrame?: () => void }).releaseLateFrame = () => {
      dispatch.call(this, event);
    };
    return true;
  };
}

const unused = defineComponent({ render: () => h('p', 'Unexpected workbench page') });
createApp(App, { workbench: unused, filePreview: unused })
  .use(i18n)
  .use(tooltipPlugin)
  .mount('#app');
