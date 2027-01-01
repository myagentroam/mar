import { createApp, watch } from 'vue';
import {
  TooltipService,
  TOOLTIP_SERVICE_KEY
} from '../../../packages/web-core/src/service/tooltip-service.js';
import SharedTooltipHost from '../../../packages/web-core/src/view/overlays/SharedTooltipHost.vue';

// The local page owns one document, including controls mounted by separate Vue roots.
export const tooltips = new TooltipService(document);
const root = document.createElement('div');
document.body.append(root);
if (location.hash === '#actions') {
  // Keep the accessible description with the button; the bubble is painted below this view.
  root.hidden = true;
  root.id = 'caption-description';
  tooltips.connect(root.id);
  watch(tooltips.active, (active) => {
    root.textContent = active?.content ?? '';
  });
} else if (location.hash !== '#hint')
  createApp(SharedTooltipHost).provide(TOOLTIP_SERVICE_KEY, tooltips).mount(root);
