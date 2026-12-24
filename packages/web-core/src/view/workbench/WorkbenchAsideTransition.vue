<script setup lang="ts">
defineProps<{ enabled: boolean }>();

// A leaving v-if panel stays in the DOM; a retained v-show panel can re-enter mid-leave.
function startLeave(panel: Element) {
  panel.setAttribute('inert', '');
}
function startEnter(panel: Element) {
  panel.removeAttribute('inert');
}
</script>

<template>
  <Transition
    name="workspace-aside"
    :css="enabled"
    @before-enter="startEnter"
    @before-leave="startLeave"
  >
    <slot />
  </Transition>
</template>

<style>
@media (min-width: 768px) and (prefers-reduced-motion: no-preference) {
  /* Work sizes the grid track; Chat sizes the flex item itself. */
  .workspace-grid {
    transition-property: grid-template-columns;
  }
  .conversation-workspace > .workbench-aside:not(.narrow-preview) {
    transition-property: width;
  }
  :is(.workspace-grid, .conversation-workspace > .workbench-aside:not(.narrow-preview)):not(
    :has(.workbench-aside-resize:is(:active, .dragging))
  ) {
    transition-duration: var(--mar-motion-duration-collapse);
    transition-timing-function: var(--mar-motion-easing-collapse);
  }
}

@media (max-width: 767px) and (prefers-reduced-motion: no-preference) {
  /* The inert panel no longer receives hits, but still covers the underlying controls. */
  :is(.workspace-grid, .conversation-workspace):has(> .workspace-aside-leave-active)::after {
    content: '';
    position: fixed;
    inset: var(--mar-sidebar-header-height) 0 0;
    z-index: 12;
  }
  .workspace-aside-enter-active,
  .workspace-aside-leave-active {
    transition:
      transform var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse),
      opacity var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
  }
  .workspace-aside-enter-from,
  .workspace-aside-leave-to {
    transform: translateX(0.75rem);
    opacity: 0;
  }
}
</style>
