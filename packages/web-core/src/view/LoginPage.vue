<script setup lang="ts">
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { desktopHost } from '../service/desktop-host.js';
import type { LoginCredentials } from '../service/admin-auth-service.js';
import { onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AuthEntryPanel from './auth/AuthEntryPanel.vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';

const props = defineProps<{
  readonly loading: boolean;
  readonly logoUrl: string;
}>();

const emit = defineEmits<{
  login: [credentials: LoginCredentials];
}>();

const username = ref('');
const password = ref('');
const { t } = useI18n();

const host = desktopHost()?.savedLogin;
const available = ref(false);
const remember = ref(false);
const forgetting = ref(false);
const error = ref('');
let filled = false;
let restoredUser: string | undefined;
onMounted(async () => {
  const restored = await host?.fill().catch(() => undefined);
  available.value = restored !== undefined;
  remember.value = filled = restored === true;
  if (filled) restoredUser = username.value;
});
watch(username, () => {
  if (restoredUser !== undefined && username.value !== restoredUser) {
    restoredUser = undefined;
    remember.value = false;
  }
  if (filled) {
    password.value = '';
    filled = false;
  }
});
watch(password, () => {
  filled = false;
});
async function changeRemember(value: boolean) {
  error.value = '';
  if (!value) {
    forgetting.value = true;
    try {
      if (!(await host?.forget())) throw new Error();
      restoredUser = undefined;
      if (filled) password.value = '';
    } catch {
      error.value = t('auth.forgetFailed');
      return;
    } finally {
      forgetting.value = false;
    }
  }
  remember.value = value;
}

function submit(event: SubmitEvent): void {
  if (props.loading || forgetting.value) return;
  // Autofill can change the native fields without firing v-model input events.
  const fields = (event.currentTarget as HTMLFormElement).elements;
  const user = fields.namedItem('username') as HTMLInputElement;
  const secret = fields.namedItem('password') as HTMLInputElement;
  username.value = user.value;
  error.value = '';
  emit('login', {
    username: user.value,
    password: secret.value,
    ...(remember.value ? { remember: true } : {})
  });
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
    <form data-desktop-login method="post" class="auth-form mar-ui-form" @submit.prevent="submit">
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
      <MarCheckbox
        v-if="available"
        :model-value="remember"
        :disabled="loading || forgetting"
        @update:model-value="changeRemember"
        >{{ t('auth.remember') }}</MarCheckbox
      >
      <span v-if="error" role="alert">{{ error }}</span>
      <MarButton :disabled="forgetting" type="primary" native-type="submit" :loading="loading">
        {{ t('auth.login') }}
      </MarButton>
    </form>
    <slot name="identity-extension" />
  </AuthEntryPanel>
</template>
