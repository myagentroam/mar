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
.mar-ui-dropdown--submenu
  > .mar-ui-dropdown__popup:is([data-side='right'], [data-side='left'])::after {
  content: '';
  position: absolute;
  inset-block: 0;
  /* Absolute positioning starts inside the popup's 1px border. */
  width: calc(var(--mar-ui-submenu-gap) + 1px);
}
.mar-ui-dropdown--submenu > .mar-ui-dropdown__popup[data-side='right']::after {
  right: 100%;
}
.mar-ui-dropdown--submenu > .mar-ui-dropdown__popup[data-side='left']::after {
  left: 100%;
}
.mar-ui-dropdown__popup[data-pointer-driven]:focus {
  outline-style: none;
}
.mar-ui-dropdown__popup {
  width: max-content;
}
</style>
