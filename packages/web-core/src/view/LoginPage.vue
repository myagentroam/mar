<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import AuthEntryPanel from './auth/AuthEntryPanel.vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';

const props = defineProps<{
  readonly loading: boolean;
  readonly logoUrl: string;
}>();

const emit = defineEmits<{
  login: [credentials: { readonly username: string; readonly password: string }];
}>();

const username = ref('');
const password = ref('');
const { t } = useI18n();

function submit(event: SubmitEvent): void {
  if (props.loading) return;
  // Autofill can change the native fields without firing v-model input events.
  const fields = (event.currentTarget as HTMLFormElement).elements;
  const user = fields.namedItem('username') as HTMLInputElement;
  const secret = fields.namedItem('password') as HTMLInputElement;
  username.value = user.value;
  emit('login', { username: user.value, password: secret.value });
  secret.value = '';
  password.value = '';
}
</script>

<template>
  <AuthEntryPanel
    title-id="login-title"
    :title="t('auth.title')"
    :summary="t('auth.summary')"
    :logo-url="logoUrl"
  >
    <form method="post" class="auth-form mar-ui-form" @submit.prevent="submit">
      <label
        >{{ t('auth.username')
        }}<MarInput
          v-model="username"
          name="username"
          :placeholder="t('auth.usernamePlaceholder')"
          autocomplete="username"
      /></label>
      <label
        >{{ t('auth.password')
        }}<MarInput
          v-model="password"
          name="password"
          type="password"
          :placeholder="t('auth.passwordPlaceholder')"
          autocomplete="current-password"
      /></label>
      <MarButton type="primary" native-type="submit" :loading="loading">
        {{ t('auth.login') }}
      </MarButton>
    </form>
    <slot name="identity-extension" />
  </AuthEntryPanel>
</template>
