<script setup lang="ts">
// One collapse motion and focus boundary for history groups and file directories.
defineProps<{ readonly open: boolean }>();
function disableLeavingBranch(element: Element): void {
  (element as HTMLElement).inert = true;
}
</script>
<template>
  <Transition name="conversation-branch" @before-leave="disableLeavingBranch">
    <div v-if="open" class="conversation-branch">
      <div class="conversation-branch-content"><slot /></div>
    </div>
  </Transition>
</template>
<style scoped>
.conversation-branch {
  display: grid;
  grid-template-rows: 1fr;
}

.conversation-branch-content {
  min-height: 0;
  min-width: 0;
}

.conversation-branch-enter-active,
.conversation-branch-leave-active {
  overflow: clip;
  transition: grid-template-rows var(--mar-motion-duration-collapse)
    var(--mar-motion-easing-collapse);
}

.conversation-branch-enter-from,
.conversation-branch-leave-to {
  grid-template-rows: 0fr;
}

@media (prefers-reduced-motion: reduce) {
  .conversation-branch-enter-active,
  .conversation-branch-leave-active {
    transition: none;
  }
}
</style>
