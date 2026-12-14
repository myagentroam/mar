<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import './auth/auth-entry.css';

const props = defineProps<{
  readonly password: string;
  readonly validationError: string;
  readonly loading: boolean;
}>();

const emit = defineEmits<{
  'update:password': [value: string];
  clearError: [];
  submit: [
    input: {
      readonly currentPassword: string;
      readonly password: string;
      readonly confirmation: string;
    }
  ];
}>();
const currentPassword = ref('');
const confirmation = ref('');
const { t } = useI18n();
function submit(): void {
  if (props.loading) return;
  emit('submit', {
    currentPassword: currentPassword.value,
    password: props.password,
    confirmation: confirmation.value
  });
}
</script>

<template>
  <section class="gate-panel" aria-labelledby="password-title">
    <p class="eyebrow">{{ t('passwordGate.firstUse') }}</p>
    <h1 id="password-title">{{ t('passwordGate.title') }}</h1>
    <p class="lede">{{ t('passwordGate.summary') }}</p>
    <p class="lede">{{ t('passwordGate.requirement') }}</p>
    <form class="auth-form mar-ui-form" novalidate @submit.prevent="submit">
      <label
        >{{ t('passwordGate.current')
        }}<MarInput
          v-model="currentPassword"
          type="password"
          autocomplete="current-password"
          @input="emit('clearError')"
      /></label>
      <label
        >{{ t('passwordGate.next')
        }}<MarInput
          :model-value="password"
          type="password"
          autocomplete="new-password"
          @update:model-value="emit('update:password', String($event))"
          @input="emit('clearError')"
      /></label>
      <label
        >{{ t('passwordGate.confirmation')
        }}<MarInput
          v-model="confirmation"
          type="password"
          autocomplete="new-password"
          @input="emit('clearError')"
      /></label>
      <p v-if="validationError" class="password-form-error" role="alert">
        {{ validationError }}
      </p>
      <MarButton
        :disabled="password.length < 8 || currentPassword.length === 0 || confirmation.length === 0"
        :loading="loading"
        type="primary"
        native-type="submit"
        >{{ t('passwordGate.submit') }}</MarButton
      >
    </form>
  </section>
</template>
<style scoped>
.eyebrow {
  margin: 0 0 0.55rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  letter-spacing: 0.06em;
  text-align: center;
}

.password-form-error {
  grid-column: 1 / -1;
  margin: 0;
  color: var(--mar-control-color-danger);
  font-size: var(--mar-font-size-meta);
  line-height: 1.4;
}
</style>
