<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import type { AutomationWebhookChannel } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { managementDateTime } from '../../util/time-presentation.js';
import { errorSummary } from '../../util/error-presentation.js';
import type {
  AutomationWebhookSecret,
  AutomationKey,
  automationClient
} from '../../service/automation-client.js';

// The tab owns transient Secret plaintext. Leaving the tab cancels reads and discards it.
const props = defineProps<{
  taskKey: AutomationKey | undefined;
  client: ReturnType<typeof automationClient>;
  supported: boolean;
  manageable: boolean;
  enabled: boolean;
  contextEnabled: boolean;
  contextSupported: boolean;
  saving: boolean;
}>();
const emit = defineEmits<{
  createDraft: [];
  'update:contextEnabled': [enabled: boolean];
  'update:enabled': [enabled: boolean];
}>();
const msg = (key: string) => translate(`generated.automation.${key}`);
const channels = ['github', 'gitlab'] as const;
const items = ref<AutomationWebhookSecret[]>();
const plaintext = ref<Record<string, string>>({});
const loading = ref(false);
const pending = ref<string>();
const failure = ref<unknown>();
const name = ref('');
let read = new AbortController();
watch(
  () => props.taskKey,
  () => {
    void load();
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  read.abort();
  plaintext.value = {};
});

async function load(): Promise<void> {
  read.abort();
  read = new AbortController();
  const { signal } = read;
  plaintext.value = {};
  items.value = undefined;
  if (!props.taskKey || !props.supported || !props.manageable) return;
  failure.value = undefined;
  loading.value = true;
  try {
    const response = await props.client.secrets(props.taskKey, signal);
    if (!signal.aborted) items.value = response.secrets;
  } catch (error) {
    if (!signal.aborted) failure.value = error;
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}

async function act(
  action: string,
  run: (key: AutomationKey, signal: AbortSignal) => Promise<void>
) {
  if (!props.taskKey || pending.value || props.saving) return;
  const { signal } = read;
  pending.value = action;
  failure.value = undefined;
  try {
    await run(props.taskKey, signal);
  } catch (error) {
    if (!signal.aborted) failure.value = error;
  } finally {
    if (!signal.aborted) pending.value = undefined;
  }
}
function create() {
  return act('create', async (key, signal) => {
    const row = await props.client.createSecret(key, name.value);
    if (signal.aborted) return;
    items.value = [row, ...(items.value ?? [])];
    name.value = '';
  });
}
function reveal(id: string) {
  if (plaintext.value[id] !== undefined) {
    delete plaintext.value[id];
    return;
  }
  return act(id, async (key, signal) => {
    const result = await props.client.revealSecret(key, id, signal);
    if (!signal.aborted) plaintext.value[id] = result.secret;
  });
}
function revoke({ id, name, createdAt }: AutomationWebhookSecret) {
  return act(id, async (key, signal) => {
    try {
      await MarMessageBox.confirm(
        translate(
          items.value?.length === 1
            ? 'generated.automation.webhookRevokeLast'
            : 'generated.automation.webhookRevokeConfirm',
          { name: name || managementDateTime(createdAt) }
        ),
        msg('webhookRevokeTitle'),
        {
          type: 'danger',
          confirmButtonText: msg('webhookRevoke'),
          signal,
          submit: async () => {
            await props.client.revokeSecret(key, id);
          }
        }
      );
    } catch {
      return;
    }

    if (signal.aborted) return;
    delete plaintext.value[id];
    items.value = items.value?.filter((item) => item.id !== id);
  });
}
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    showMessage(msg('webhookCopied'), 'success');
  } catch (error) {
    showMessage(msg('webhookCopyFailed'), 'error', error);
  }
}
function copyUrl(channel: AutomationWebhookChannel) {
  if (props.taskKey)
    void copy(
      new URL(
        `/webhooks/${encodeURIComponent(props.taskKey.id)}/channel/${channel}`,
        location.origin
      ).href
    );
}
</script>

<template>
  <section class="webhook-settings" aria-label="Webhook">
    <p v-if="!supported">{{ msg('webhookUnavailable') }}</p>
    <template v-else-if="!taskKey">
      <p>{{ msg('webhookSaveFirst') }}</p>
      <MarButton :loading="saving" @click="emit('createDraft')">{{
        msg('webhookSaveDraft')
      }}</MarButton>
    </template>
    <template v-else>
      <div class="webhook-links">
        <MarButton
          v-for="channel in channels"
          :key="channel"
          :icon="channel"
          @click="copyUrl(channel)"
        >
          {{ msg(channel === 'github' ? 'webhookCopyGithub' : 'webhookCopyGitlab') }}
        </MarButton>
      </div>
      <div class="webhook-toggle">
        <label
          >{{ msg('webhookEnabled') }}
          <MarSwitch
            :model-value="enabled"
            :disabled="!manageable || saving || !!pending || (!enabled && !items?.length)"
            @update:model-value="emit('update:enabled', $event === true)"
          />
        </label>
        <div v-if="contextSupported || contextEnabled" class="webhook-context">
          <label
            >{{ msg('webhookContext') }}
            <MarSwitch
              :model-value="contextEnabled"
              :disabled="
                !manageable ||
                saving ||
                !!pending ||
                (!contextEnabled && (!enabled || !contextSupported))
              "
              @update:model-value="emit('update:contextEnabled', $event === true)"
            />
          </label>
          <button
            v-tooltip="{ content: msg('webhookContextHint'), touch: true, showOnClick: true }"
            class="mar-icon-button mar-icon-action mar-icon-action--inline"
            type="button"
            :aria-label="msg('webhookContextExample')"
          >
            <MarIcon name="info" />
          </button>
        </div>
        <p v-if="!manageable">{{ msg('webhookOwnerOnly') }}</p>
      </div>
      <template v-if="manageable">
        <form class="webhook-create" @submit.prevent="create">
          <MarInput
            v-model="name"
            class="webhook-name"
            :aria-label="msg('webhookSecretName')"
            :placeholder="msg('webhookSecretName')"
            maxlength="160"
          />
          <MarButton
            type="primary"
            native-type="submit"
            :loading="pending === 'create'"
            :disabled="saving || !!pending || !items"
            >{{ msg('webhookCreateSecret') }}</MarButton
          >
        </form>
        <p v-if="failure" role="alert">{{ errorSummary(failure, msg('webhookLoadFailed')) }}</p>
        <MarButton v-if="!items && failure" link @click="load">{{
          $t('common.loadFailedRetry')
        }}</MarButton>
        <p v-else-if="loading" role="status">{{ $t('common.loading') }}</p>
        <p v-else-if="items?.length === 0">{{ msg('webhookNoSecrets') }}</p>
        <div v-else-if="items" class="webhook-records">
          <p class="webhook-records-title">{{ msg('webhookSecrets') }}</p>
          <MarTable
            :data="items"
            row-key="id"
            :aria-label="msg('webhookSecrets')"
            table-layout="auto"
          >
            <MarTableColumn :label="msg('webhookName')" min-width="145">
              <template #default="{ row }">{{ row.name ?? msg('webhookUnnamed') }}</template>
            </MarTableColumn>
            <MarTableColumn :label="msg('webhookValue')" min-width="118">
              <template #default="{ row }">
                <div class="webhook-secret">
                  <code>{{ plaintext[row.id] ?? '••••••••' }}</code>
                  <div class="webhook-secret-tools">
                    <MarButton
                      text
                      :icon="plaintext[row.id] ? 'view-off' : 'view'"
                      :aria-label="
                        msg(plaintext[row.id] ? 'webhookHideSecret' : 'webhookRevealSecret')
                      "
                      :disabled="!!pending || saving"
                      @click="reveal(row.id)"
                    />
                    <MarButton
                      v-if="plaintext[row.id]"
                      text
                      icon="copy"
                      :aria-label="msg('webhookCopySecret')"
                      @click="copy(plaintext[row.id]!)"
                    />
                  </div>
                </div>
              </template>
            </MarTableColumn>
            <MarTableColumn :label="msg('webhookCreatedAt')" min-width="152">
              <template #default="{ row }">
                <span class="webhook-created">{{ managementDateTime(row.createdAt) }}</span>
              </template>
            </MarTableColumn>
            <MarTableColumn :label="msg('webhookActions')" min-width="72">
              <template #default="{ row }">
                <MarButton
                  link
                  type="danger"
                  :disabled="!!pending || saving"
                  @click="revoke(row)"
                  >{{ msg('webhookRevoke') }}</MarButton
                >
              </template>
            </MarTableColumn>
          </MarTable>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.webhook-settings {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.webhook-settings p {
  margin: 0;
}
.webhook-toggle {
  display: grid;
  gap: 6px;
  color: var(--mar-text-secondary);
}
.webhook-context,
.webhook-toggle label {
  display: flex;
  align-items: center;
  gap: 8px;
}
.webhook-toggle label {
  justify-content: space-between;
  width: 15em;
  max-width: 100%;
}
.webhook-links,
.webhook-create {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.webhook-name {
  flex: 1 1 200px;
}
.webhook-records {
  min-width: 0;
}
.webhook-records .webhook-records-title {
  font-weight: 600;
  margin-block-end: 8px;
}
.webhook-secret {
  display: flex;
  align-items: center;
  gap: 8px;
}
.webhook-secret code,
.webhook-created {
  white-space: nowrap;
}
.webhook-links .mar-ui-button + .mar-ui-button,
.webhook-secret-tools .mar-ui-button + .mar-ui-button {
  margin-inline-start: 0;
}
.webhook-secret-tools .mar-ui-button {
  min-height: var(--mar-compact-control-size);
  padding-inline: 2px;
}
.webhook-secret-tools {
  gap: 10px;
  display: flex;
  flex: none;
}
</style>
