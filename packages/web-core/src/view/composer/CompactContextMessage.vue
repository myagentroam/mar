<script setup lang="ts">
defineProps<{ readonly question: string; readonly contextUsageLabel: string }>();
</script>

<template>
  <div>
    <p class="question">{{ question }}</p>
    <p class="usage">{{ contextUsageLabel }}</p>
  </div>
</template>

<style scoped>
.question {
  margin: 0;
}

.usage {
  margin: 8px 0 0;
  white-space: pre-line;
  color: var(--mar-ui-text-secondary);
}
</style>
