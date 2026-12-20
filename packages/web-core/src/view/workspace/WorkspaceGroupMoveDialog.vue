<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import type { Workspace } from '../../model/workbench.js';
import { translate } from '../../service/locale-preference-service.js';
import { groupWorkspaceTree } from '../../util/workspace-tree-filter.js';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';

const props = defineProps<{ workspace: Workspace; workspaces: readonly Workspace[] }>();
const emit = defineEmits<{ save: [groupName: string | null]; close: [] }>();
const groupHintId = useId();
const groupErrorId = useId();
const name = ref<string | undefined>(props.workspace.groupName?.trim() ?? '');
const options = computed(() =>
  groupWorkspaceTree(props.workspaces)
    .map((group) => group.groupName)
    .filter((groupName): groupName is string => groupName !== null)
);
const tooLong = computed(() => (name.value?.trim().length ?? 0) > 128);
function save(): void {
  if (!tooLong.value) emit('save', name.value?.trim() || null);
}
</script>
<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="true"
    @update:model-value="!$event && emit('close')"
    :title="translate('generated.workspaceTree.moveWorkspaceToGroup')"
    width="min(440px, calc(100vw - 32px))"
  >
    <div class="workspace-group-move-control">
      <MarSelect
        v-model="name"
        :aria-invalid="tooLong || undefined"
        :aria-describedby="tooLong ? `${groupHintId} ${groupErrorId}` : groupHintId"
        allow-create
        clearable
        default-first-option
        filterable
        :aria-label="translate('generated.workspaceTree.workspaceGroupName')"
        :placeholder="translate('generated.workspaceTree.workspaceGroupMovePlaceholder')"
      >
        <MarOption
          v-for="groupName in options"
          :key="groupName"
          :label="groupName"
          :value="groupName"
        />
      </MarSelect>
    </div>
    <p :id="groupHintId" class="mar-form-hint">
      {{ translate('generated.workspaceTree.emptyWorkspaceGroupLeavesUngrouped') }}
    </p>
    <p v-if="tooLong" :id="groupErrorId" class="mar-form-error" role="alert">
      {{ translate('generated.workspaceTree.workspaceGroupNameTooLong') }}
    </p>
    <template #footer>
      <MarButton @click="emit('close')">{{
        translate('generated.workspaceTree.cancel')
      }}</MarButton>
      <MarButton type="primary" :disabled="tooLong" @click="save">{{
        translate('generated.workspaceTree.save')
      }}</MarButton>
    </template>
  </MarDialog>
</template>
<style scoped>
.workspace-group-move-control {
  display: flex;
  align-items: center;
  gap: 8px;
}

.workspace-group-move-control :deep(.mar-ui-select) {
  flex: 1 1 auto;
}
</style>
