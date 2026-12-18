<script setup lang="ts">
// Consume contextmenu on the command surface without affecting the trigger or its source content.
import { inject, shallowRef } from 'vue';
import { dropdownContext } from './dropdown-context.js';
import '../popup/surface.css';

const dropdown = inject(dropdownContext);
const surface = dropdown?.surface ?? shallowRef(null);
</script>

<template>
  <div
    :id="dropdown?.menuId"
    ref="surface"
    role="menu"
    tabindex="-1"
    class="mar-ui-popup mar-ui-dropdown__popup"
    :class="dropdown?.popupClass.value"
    :style="[dropdown?.popupStyle.value]"
    popover="manual"
    :aria-labelledby="$attrs['aria-label'] ? undefined : dropdown?.triggerId.value"
    @contextmenu.prevent.stop
  >
    <div class="mar-ui-popup__content"><slot /></div>
  </div>
</template>

<style scoped>
/* Bridge the visual gap without covering adjacent commands when placement flips. */
.mar-ui-dropdown--submenu > .mar-ui-dropdown__popup[data-side='right']::after {
  content: '';
  position: absolute;
  inset-block: 0;
  right: 100%;
  /* Absolute positioning starts inside the popup's 1px border. */
  width: calc(var(--mar-ui-submenu-gap) + 1px);
}
.mar-ui-dropdown__popup[data-pointer-driven]:focus {
  outline-style: none;
}
.mar-ui-dropdown__popup {
  --mar-ui-popup-radius: 12px;
  --mar-ui-menu-row-height: 32px;
  --mar-ui-menu-row-padding: 10px;
  --mar-ui-menu-row-gap: 8px;
  --mar-ui-menu-icon-size: 16px;
  --mar-ui-menu-chevron-size: 12px;
  width: max-content;
  padding: 0;
}
.mar-ui-dropdown__popup > .mar-ui-popup__content {
  padding: var(--mar-ui-popup-padding, 5px);
}
/* Keep the opaque theme surface when the backdrop cannot be blurred. */
@supports (backdrop-filter: blur(1px)) {
  .mar-ui-dropdown__popup {
    background-color: color-mix(in srgb, var(--mar-ui-overlay-surface) 92%, transparent);
    backdrop-filter: blur(18px) saturate(120%);
  }
}
@media (max-width: 767px) {
  .mar-ui-dropdown__popup {
    --mar-ui-popup-radius: 16px;
    --mar-ui-menu-row-height: 38px;
    --mar-ui-menu-icon-size: 17px;
    --mar-ui-menu-chevron-size: 13px;
  }
}
</style>
