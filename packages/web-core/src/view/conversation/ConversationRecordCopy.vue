<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type { ConversationItem } from '../../model/workbench.js';
import { translate } from '../../service/locale-preference-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';

const props = defineProps<{ record: ConversationItem | readonly ConversationItem[] }>();
const emit = defineEmits<{ copy: [text: string, onSuccess: () => void] }>();
// A stable row can gain calls while the clipboard write is pending. Feedback belongs
// to the clicked membership, without remounting the focused button on every append.
const membership = computed(() =>
  'id' in props.record
    ? `item:${props.record.id}`
    : JSON.stringify(props.record.map((item) => item.id))
);
const copiedMembership = ref<string>();
const copied = computed(
  () => copiedMembership.value !== undefined && copiedMembership.value === membership.value
);
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
const label = computed(() =>
  translate(copied.value ? 'toolPresentation.detail.copied' : 'toolPresentation.detail.copy')
);
function copy() {
  const clicked = membership.value;
  emit('copy', JSON.stringify(props.record, null, 2), () => {
    if (disposed || clicked !== membership.value) return;
    if (timer !== undefined) clearTimeout(timer);
    copiedMembership.value = clicked;
    timer = setTimeout(() => {
      copiedMembership.value = undefined;
      timer = undefined;
    }, 500);
  });
}
onBeforeUnmount(() => {
  disposed = true;
  if (timer !== undefined) clearTimeout(timer);
});
</script>

<template>
  <button
    v-tooltip="label"
    type="button"
    class="tool-detail-copy mar-icon-button mar-icon-action"
    :aria-label="label"
    @click.stop="copy"
  >
    <MarIcon :name="copied ? 'check' : 'copy'" />
  </button>
</template>

<style scoped>
.tool-detail-copy {
  position: absolute;
  top: 0.5rem;
  right: var(--conversation-copy-end, 0.5rem);
  display: inline-flex;
  width: var(--mar-utility-control-size);
  height: var(--mar-utility-control-size);
  align-items: center;
  justify-content: center;
  border-radius: var(--mar-radius-control);
  padding: 0;
}
</style>
