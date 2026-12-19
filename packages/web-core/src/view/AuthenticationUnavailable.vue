<script setup lang="ts">
import AuthEntryPanel from './auth/AuthEntryPanel.vue';
import { MarLink } from '@myagentroam/mar-ui/link';
import { MarButton } from '@myagentroam/mar-ui/button';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useDocumentationAvailability } from '../service/documentation-availability.js';
import {
  DEFAULT_LOCALE,
  localizedDocsPath,
  parseLocale
} from '../service/locale-preference-service.js';

defineProps<{ readonly loading: boolean; readonly logoUrl: string }>();
defineEmits<{ retry: [] }>();
const { t, locale } = useI18n();
const documentationAvailable = useDocumentationAvailability();
const helpPath = computed(() =>
  localizedDocsPath(parseLocale(locale.value) ?? DEFAULT_LOCALE, 'getting-started/overview')
);
</script>

<template>
  <AuthEntryPanel
    title-id="auth-unavailable-title"
    :title="t('auth.unavailableTitle')"
    :summary="t('auth.unavailableSummary')"
    :logo-url="logoUrl"
  >
    <div class="actions">
      <MarButton type="primary" :loading="loading" @click="$emit('retry')">{{
        t('auth.retry')
      }}</MarButton>
      <MarLink v-if="documentationAvailable" :href="helpPath">{{ t('auth.help') }}</MarLink>
    </div>
  </AuthEntryPanel>
</template>

<style scoped>
.actions {
  display: grid;
  justify-items: center;
  gap: 12px;
  margin-top: 26px;
}
.actions > button {
  width: 100%;
}
</style>
