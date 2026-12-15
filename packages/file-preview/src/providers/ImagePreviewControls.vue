<script lang="ts">
import type { ImagePreviewPoint } from './image-preview-geometry.js';

export interface ImagePreviewControlState {
  readonly canZoomOut: boolean;
  readonly canZoomIn: boolean;
  readonly canPan: boolean;
  readonly zoomBy: (factor: number) => void;
  readonly fit: () => void;
  readonly canPanToward: (direction: ImagePreviewPoint) => boolean;
  readonly panByViewportStep: (direction: ImagePreviewPoint) => void;
}
</script>

<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { inject } from 'vue';
import { marUiTooltipDirectiveKey } from '@myagentroam/mar-ui/tooltip';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { imagePreviewLabels } from './image-preview-labels.js';
import type { PreviewLocale } from '../types.js';

defineProps<{
  controls: ImagePreviewControlState;
  locale?: PreviewLocale;
  placement?: 'top' | 'bottom';
  animatedMenu?: boolean;
  labeled?: boolean;
}>();

const vTooltip = inject(marUiTooltipDirectiveKey, undefined) ?? {};

const directions = [
  { key: 'up', icon: 'chevron-up', x: 0, y: 1 },
  { key: 'down', icon: 'chevron-down', x: 0, y: -1 },
  { key: 'left', icon: 'chevron-left', x: 1, y: 0 },
  { key: 'right', icon: 'chevron-right', x: -1, y: 0 }
] as const;
</script>

<template>
  <div
    class="mar-image-preview-controls"
    role="group"
    :aria-label="imagePreviewLabels[locale ?? 'en-US'].actions"
  >
    <MarButton
      class="image-preview-control"
      v-tooltip="imagePreviewLabels[locale ?? 'en-US'].zoomOut"
      :aria-label="imagePreviewLabels[locale ?? 'en-US'].zoomOut"
      :icon="marIcon('zoom-out')"
      :disabled="!controls.canZoomOut"
      :circle="!labeled"
      :text="labeled"
      @click="controls.zoomBy(1 / 1.5)"
    >
      <template v-if="labeled" #default>{{
        imagePreviewLabels[locale ?? 'en-US'].zoomOut
      }}</template></MarButton
    >
    <MarButton
      class="image-preview-control"
      v-tooltip="imagePreviewLabels[locale ?? 'en-US'].fit"
      :aria-label="imagePreviewLabels[locale ?? 'en-US'].fit"
      :icon="marIcon('fit')"
      :disabled="!controls.canZoomOut"
      :circle="!labeled"
      :text="labeled"
      @click="controls.fit()"
    >
      <template v-if="labeled" #default>{{
        imagePreviewLabels[locale ?? 'en-US'].fit
      }}</template></MarButton
    >
    <MarButton
      class="image-preview-control"
      v-tooltip="imagePreviewLabels[locale ?? 'en-US'].zoomIn"
      :aria-label="imagePreviewLabels[locale ?? 'en-US'].zoomIn"
      :icon="marIcon('zoom-in')"
      :disabled="!controls.canZoomIn"
      :circle="!labeled"
      :text="labeled"
      @click="controls.zoomBy(1.5)"
    >
      <template v-if="labeled" #default>{{
        imagePreviewLabels[locale ?? 'en-US'].zoomIn
      }}</template></MarButton
    >
    <MarDropdown
      :placement="placement ?? 'top'"
      :disabled="!controls.canPan"
      :popper-class="animatedMenu ? 'mar-ui-popup--animated-exit' : ''"
    >
      <MarButton
        class="image-preview-control"
        v-tooltip="imagePreviewLabels[locale ?? 'en-US'].pan.label"
        :aria-label="imagePreviewLabels[locale ?? 'en-US'].pan.label"
        :icon="marIcon('pan')"
        :circle="!labeled"
        :text="labeled"
      >
        <template v-if="labeled" #default>{{
          imagePreviewLabels[locale ?? 'en-US'].pan.label
        }}</template></MarButton
      >
      <template #dropdown>
        <MarDropdownMenu :aria-label="imagePreviewLabels[locale ?? 'en-US'].pan.label">
          <MarDropdownItem
            v-for="direction in directions"
            :key="direction.key"
            :icon="direction.icon"
            :disabled="!controls.canPanToward(direction)"
            @click="controls.panByViewportStep(direction)"
          >
            {{ imagePreviewLabels[locale ?? 'en-US'].pan[direction.key] }}
          </MarDropdownItem>
        </MarDropdownMenu>
      </template>
    </MarDropdown>
  </div>
</template>

<style scoped>
.mar-image-preview-controls {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--floating-action-gap, var(--image-action-gap, 0.375rem));
}

.mar-image-preview-controls > .image-preview-control {
  margin-inline-start: 0;
}
</style>
