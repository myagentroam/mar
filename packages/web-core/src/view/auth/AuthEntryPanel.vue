<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import './auth-entry.css';

// Shared presentation for password entry pages; callers own validation and authentication.
defineProps<{
  readonly title: string;
  readonly titleId: string;
  readonly logoUrl: string;
  readonly summary?: string | undefined;
}>();
const { t } = useI18n();
</script>

<template>
  <section class="gate-panel" :aria-labelledby="titleId">
    <div class="login-brand">
      <img :src="logoUrl" alt="" />
      <strong>{{ t('common.productName') }}</strong>
    </div>
    <h1 :id="titleId">{{ title }}</h1>
    <p v-if="summary" class="lede">{{ summary }}</p>
    <slot />
  </section>
</template>

<style scoped>
.login-brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  margin-bottom: 25px;
}

.login-brand img {
  display: block;
  width: 60px;
  height: 54px;
  flex: 0 0 auto;
  object-fit: contain;
}

.login-brand strong {
  color: var(--mar-text-primary);
  font-size: 1.0625rem;
  font-weight: 600;
  letter-spacing: -0.02em;
}
</style>
