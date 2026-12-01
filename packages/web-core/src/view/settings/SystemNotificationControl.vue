<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { computed, ref, useId } from 'vue';
import type { WorkbenchNotificationService } from '../../service/workbench-notification-service.js';
import { translate } from '../../service/locale-preference-service.js';

const props = defineProps<{
  readonly service: WorkbenchNotificationService['systemNotifications'];
}>();
const mobilePush = computed(() => props.service.mode === 'mobile-push');
const channel = computed(() => (mobilePush.value ? 'webPush' : 'systemNotifications'));
const id = useId();
const problem = computed(() => {
  const status = props.service.status.value;
  if (status === 'unsupported' && mobilePush.value) return undefined;
  return status === 'enabled' || status === 'disabled' ? undefined : status;
});
const pushAction = computed(() => {
  if (!mobilePush.value || !props.service.enabled.value) return undefined;
  if (props.service.pushStatus.value === 'actionRequired') return 'enable';
  if (props.service.pushStatus.value === 'unavailable') return 'retry';
});
const pendingPushAction = ref<'enable' | 'retry'>();
async function enablePush(): Promise<void> {
  if (pendingPushAction.value || !pushAction.value) return;
  pendingPushAction.value = pushAction.value;
  try {
    await props.service.enablePush();
  } finally {
    pendingPushAction.value = undefined;
  }
}
const blocked = computed(
  () =>
    !props.service.enabled.value &&
    (['unsupported', 'denied'].includes(props.service.status.value) ||
      (mobilePush.value &&
        !props.service.pushReady() &&
        props.service.pushStatus.value !== 'unavailable'))
);
</script>

<template>
  <section class="system-notification-control">
    <MarCheckbox
      :model-value="service.enabled.value"
      :disabled="blocked || service.requesting.value || Boolean(pendingPushAction)"
      :aria-busy="service.requesting.value || undefined"
      :aria-describedby="mobilePush ? `${id}-status` : `${id}-help ${id}-status`"
      @update:model-value="service.setEnabled"
      >{{ translate(`workbenchNotificationCenter.${channel}.title`) }}</MarCheckbox
    >
    <p v-if="!mobilePush" :id="`${id}-help`" class="mar-settings-group-help">
      {{ translate('workbenchNotificationCenter.systemNotifications.summary') }}
    </p>
    <!-- Keep the live region mounted so permission and subscription changes are announced. -->
    <div :id="`${id}-status`" role="status">
      <p v-if="mobilePush" class="mar-settings-group-help">
        {{ translate(`workbenchNotificationCenter.webPush.${service.pushStatus.value}`) }}
      </p>
      <p v-if="problem" class="mar-settings-group-help">
        {{ translate(`workbenchNotificationCenter.systemNotifications.${problem}`) }}
      </p>
    </div>
    <MarButton
      v-if="pendingPushAction || pushAction"
      link
      :loading="Boolean(pendingPushAction)"
      @click="enablePush"
      >{{
        translate(`workbenchNotificationCenter.webPush.${pendingPushAction ?? pushAction}`)
      }}</MarButton
    >
  </section>
</template>
