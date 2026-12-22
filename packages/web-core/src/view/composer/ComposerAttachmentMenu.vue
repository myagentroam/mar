<script setup lang="ts">
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';

type Source = 'camera' | 'photos' | 'files';
const props = defineProps<{
  input: HTMLInputElement | undefined;
  label: string;
  buttonClass: string;
  disabled?: boolean;
}>();
const prototype = typeof HTMLInputElement === 'undefined' ? undefined : HTMLInputElement.prototype;
const supportsCapture = prototype && 'capture' in prototype;
const supportsPhotos = prototype && 'accept' in prototype;
const supportsFiles = !prototype || 'files' in prototype;

function choose(source: Source) {
  const input = props.input;
  if (!input || input.disabled || props.disabled) return;
  // Keep native activation synchronous and reuse the owner's target-bound input.
  input.multiple = source !== 'camera';
  if (source === 'files') input.removeAttribute('accept');
  else input.setAttribute('accept', 'image/*');
  if (source === 'camera') input.setAttribute('capture', 'environment');
  else input.removeAttribute('capture');
  input.click();
}
</script>

<template>
  <!-- @vue-generic {Source} -->
  <MarDropdown
    placement="top-start"
    :persistent="false"
    :disabled="disabled || !supportsFiles"
    @command="choose"
  >
    <button
      v-tooltip="label"
      class="mar-composer-attachment mar-icon-action"
      :class="buttonClass"
      type="button"
      :aria-label="label"
    >
      <MarIcon name="plus" />
    </button>
    <template #dropdown>
      <MarDropdownMenu :aria-label="label">
        <MarDropdownItem v-if="supportsCapture" command="camera" icon="camera">{{
          translate('generated.composerToolbar.takePhoto')
        }}</MarDropdownItem>
        <MarDropdownItem v-if="supportsPhotos" command="photos" icon="image">{{
          translate('generated.composerToolbar.photos')
        }}</MarDropdownItem>
        <MarDropdownItem v-if="supportsFiles" command="files" icon="attachment">{{
          translate('generated.composerToolbar.files')
        }}</MarDropdownItem>
      </MarDropdownMenu>
    </template>
  </MarDropdown>
</template>
