import { createApp } from 'vue';
import {
  TooltipService,
  TOOLTIP_SERVICE_KEY
} from '../../../packages/web-core/src/service/tooltip-service.js';
import SharedTooltipHost from '../../../packages/web-core/src/view/overlays/SharedTooltipHost.vue';

// The local page owns one document, including controls mounted by separate Vue roots.
export const tooltips = new TooltipService(document);
const root = document.createElement('div');
document.body.append(root);
createApp(SharedTooltipHost).provide(TOOLTIP_SERVICE_KEY, tooltips).mount(root);
