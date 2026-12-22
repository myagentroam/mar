<script setup lang="ts">
import ComposerAttachmentMenu from './ComposerAttachmentMenu.vue';
import ComposerModelEffortSelect from './ComposerModelEffortSelect.vue';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import ComposerSendButton from './ComposerSendButton.vue';
import './composer-toolbar.css';
import { translate } from '../../service/locale-preference-service.js';
import {
  composerSendKeys,
  shortcutKeyLabel,
  shortcutTooltip
} from '../../service/console-shortcut-keys.js';
import { computed, ref, useTemplateRef } from 'vue';
import type { AgentRun, RunnerProfile, Session } from '../../model/workbench.js';

const props = defineProps<{
  readonly draftSessionOpen: boolean;
  readonly runner: Session['runner'];
  readonly runnerOptions: readonly { readonly value: Session['runner']; readonly label: string }[];
  readonly runnerLoading: boolean;
  readonly runnerDisabled?: boolean;
  readonly runnerLabel: string | undefined;
  readonly modelEffortSelection: string | undefined;
  readonly modelEffortLabel: string;
  readonly hideModelSelection?: boolean;
  readonly modelShortcut?: boolean;
  readonly hideAccessSelection?: boolean;
  readonly selectedModel: string;
  readonly selectedEffort: string;
  readonly models: RunnerProfile['models'];
  readonly efforts: readonly string[];
  readonly access: string;
  readonly accessLabel: string;
  readonly accessOptions: RunnerProfile['accessOptions'];
  readonly configurationDisabled: boolean;
  readonly accessDisabled: boolean;
  readonly fastEnabled: boolean;
  readonly contextUsage: { readonly percentage: number } | null | undefined;
  readonly hideContextUsage?: boolean;
  readonly contextUsageLabel: string;
  readonly canCompactContext: boolean;
  readonly mobileViewport: boolean;
  readonly contextKey?: string | undefined;
  readonly activeRun: AgentRun | undefined;
  readonly canInterrupt: boolean;
  readonly interruptVisible: boolean;
  readonly inputHasContent: boolean;
  readonly hasSelectedCommand: boolean;
  readonly loading: boolean;
  readonly submitting?: boolean;
  readonly attachmentsPending: boolean;
  readonly effortLabel: (effort: string) => string;
}>();

const emit = defineEmits<{
  files: [files: FileList];
  updateRunner: [runner: Session['runner']];
  updateModelEffort: [value: string];
  updateAccess: [value: string];
  compact: [];
  stop: [];
  send: [];
  steer: [];
}>();

const fileInput = ref<HTMLInputElement>();
const canSteer = computed(
  () =>
    props.interruptVisible &&
    props.activeRun?.status !== 'CANCELLING' &&
    props.canInterrupt &&
    !props.hasSelectedCommand
);
const sendDisabled = computed(
  () =>
    (!props.inputHasContent && !props.hasSelectedCommand) ||
    props.loading ||
    props.submitting ||
    (props.attachmentsPending && !props.hasSelectedCommand)
);
const sendTooltip = computed(() => {
  if (props.submitting) return translate('workbench.sending');
  const label = translate('generated.composerToolbar.send2');
  if (props.mobileViewport || sendDisabled.value) return label;
  return shortcutTooltip(label, [composerSendKeys[0]]);
});
const contextHint = computed(() =>
  [
    props.contextUsageLabel,
    translate(
      props.canCompactContext
        ? 'generated.composerToolbar.viewContextUsageClickToCompactContext'
        : 'generated.composerToolbar.compactUnavailable'
    )
  ].join('\n')
);
const contextPercentage = computed(() => props.contextUsage?.percentage ?? 0);
const modelSelect = useTemplateRef('modelSelect');

defineExpose({ openModelMenu: () => modelSelect.value?.openModelMenu() ?? false });

function selectFiles(event: Event): void {
  const input = event.target as HTMLInputElement;
  if (input === fileInput.value && input.files !== null) emit('files', input.files);
  input.value = '';
}
</script>

<template>
  <div class="composer-toolbar mar-composer-toolbar" :class="{ 'is-mobile': mobileViewport }">
    <input
      :key="contextKey"
      ref="fileInput"
      class="attachment-file-input"
      type="file"
      multiple
      @change="selectFiles"
    />
    <div :class="['composer-configuration', { 'has-runner-select': draftSessionOpen }]">
      <ComposerAttachmentMenu
        :key="contextKey ?? ''"
        class="composer-attachment-menu"
        button-class="composer-attachment-button"
        :input="fileInput"
        :label="translate('generated.composerToolbar.addAttachment')"
      />
      <div
        v-if="draftSessionOpen"
        class="composer-select-slot composer-runner-slot"
        :data-label="runnerLabel"
      >
        <MarSelect
          :model-value="runner"
          :tooltip="translate('common.runner')"
          :aria-label="translate('common.runner')"
          class="composer-runner-select mar-composer-dropdown-trigger"
          popper-class="composer-mini-popper composer-runner-popper"
          :disabled="runnerLoading || runnerDisabled"
          :loading="runnerLoading"
          @change="emit('updateRunner', $event)"
        >
          <MarOption
            v-for="option in runnerOptions"
            :key="option.value"
            :value="option.value"
            :label="option.label"
          />
        </MarSelect>
      </div>
      <div v-if="!hideModelSelection" class="composer-model-slot">
        <span
          v-tooltip="translate('generated.composerToolbar.fastModeIsEnabled')"
          v-if="runner === 'codex' && fastEnabled"
          class="composer-fast-badge"
          >{{ translate('common.fast') }}</span
        >
        <ComposerModelEffortSelect
          ref="modelSelect"
          :model-effort-selection="modelEffortSelection"
          :model-effort-label="modelEffortLabel"
          :configuration-disabled="configurationDisabled"
          :model-shortcut="modelShortcut"
          :models="models"
          :efforts="efforts"
          :selected-model="selectedModel"
          :selected-effort="selectedEffort"
          :effort-label="effortLabel"
          @update-model-effort="emit('updateModelEffort', $event)"
        />
      </div>
      <div
        v-if="!hideAccessSelection"
        class="composer-select-slot composer-access-slot"
        :data-label="accessLabel"
      >
        <MarSelect
          :model-value="access"
          :disabled="accessDisabled"
          :aria-label="translate('generated.composerToolbar.access')"
          class="composer-access-select mar-composer-dropdown-trigger"
          popper-class="composer-mini-popper composer-access-popper"
          @change="emit('updateAccess', String($event))"
        >
          <MarOption
            v-for="option in accessOptions"
            :key="option.id"
            :label="option.label"
            :value="option.id"
          />
        </MarSelect>
      </div>
    </div>
    <button
      v-tooltip="{ content: contextHint, placement: 'top', touch: !canCompactContext }"
      v-if="!hideContextUsage"
      class="composer-context-button mar-text-action"
      type="button"
      :aria-label="contextUsageLabel"
      :aria-description="contextHint"
      :aria-disabled="!canCompactContext"
      :style="{
        '--context-usage': `${Math.min(100, Math.max(0, contextPercentage))}%`
      }"
      @click="canCompactContext && emit('compact')"
    >
      <i aria-hidden="true" />
      <span>{{ Math.round(contextPercentage * 10) / 10 }}%</span>
    </button>
    <span v-if="!mobileViewport && !submitting" class="composer-hint">
      <span class="composer-keyboard-hint">{{
        activeRun
          ? translate('generated.composerToolbar.enterToSendCtrlEnterToSteer', {
              send: shortcutKeyLabel(composerSendKeys[0]),
              steer: shortcutKeyLabel(composerSendKeys[1])
            })
          : translate('generated.composerToolbar.enterToSendShiftAltEnterFor', {
              send: shortcutKeyLabel(composerSendKeys[0])
            })
      }}</span>
    </span>
    <button
      v-tooltip="
        activeRun?.status === 'CANCELLING'
          ? translate('generated.composerToolbar.stopping')
          : translate('generated.composerToolbar.stopRun')
      "
      v-if="interruptVisible"
      class="composer-stop-button mar-composer-action mar-composer-stop-action"
      :disabled="!canInterrupt"
      type="button"
      :aria-label="translate('generated.composerToolbar.stopRun')"
      @click="emit('stop')"
    >
      <MarIcon name="stop" />
    </button>
    <ComposerSendButton
      v-tooltip="sendTooltip"
      v-if="!canInterrupt || inputHasContent"
      class="composer-send-button mar-composer-action"
      :disabled="sendDisabled"
      :mobile-viewport="mobileViewport"
      :can-steer="canSteer"
      :context-key="`${contextKey ?? ''}:${activeRun?.id ?? ''}`"
      :submitting="submitting"
      :label="translate(submitting ? 'workbench.sending' : 'generated.composerToolbar.send')"
      @send="emit('send')"
      @steer="emit('steer')"
    />
  </div>
</template>

<style scoped>
.attachment-file-input {
  display: none;
}

.composer-configuration {
  display: flex;
  min-width: 0;
  flex: 1 1 420px;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--composer-config-gap);
}

.composer-configuration > * {
  min-width: 0;
  max-width: 100%;
  flex: 0 1 auto;
}

.composer-model-slot {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 0.18rem;
}

.composer-fast-badge {
  flex: 0 0 auto;
  border: 1px solid var(--mar-color-warning-accent);
  border-radius: 4px;
  background: var(--mar-color-warning-bg);
  color: var(--mar-color-warning-text);
  padding: 0.05rem 0.28rem;
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  line-height: 1.2;
}

.composer-model-slot > .composer-select-slot {
  min-width: 0;
}

.composer-runner-select,
.composer-access-select {
  grid-area: 1 / 1;
  width: 100%;
  max-width: 100%;
}

.composer-hint {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  flex-shrink: 0;
  margin-left: auto;
  white-space: nowrap;
}

@container (max-width: 680px) {
  .composer-hint {
    display: none;
  }
}

.composer-context-button {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 0.26rem;
  min-height: var(--mar-compact-control-size);
  border: 0;
  border-radius: var(--mar-radius-control);
  padding: 0.1rem 0.3rem;
  font-size: var(--mar-font-size-meta);
  line-height: 1;
  cursor: pointer;
}

.composer-context-button[aria-disabled='true'] {
  cursor: not-allowed;
  opacity: 0.65;
}

.composer-context-button i {
  display: block;
  width: 0.9rem;
  height: 0.9rem;
  border-radius: 50%;
  background: conic-gradient(
    var(--mar-conversation-activity-fg) var(--context-usage),
    color-mix(in srgb, var(--mar-text-secondary) 30%, transparent) 0
  );
  mask-image: radial-gradient(
    circle closest-side,
    transparent calc(100% - 0.18rem),
    #000 calc(100% - 0.18rem + 0.5px)
  );
}

@media (min-width: 768px) {
  /* Leave room for the attachment and permission controls before wrapping long names. */
  .composer-configuration:not(.has-runner-select) > .composer-model-slot {
    max-width: 60%;
  }
}

@media (max-width: 767px) {
  /* Only the configuration values shrink. Keep the actions together at the end. */
  .composer-configuration {
    flex: 1 1 auto;
    flex-wrap: nowrap;
  }

  .composer-configuration > .composer-attachment-menu {
    flex: none;
  }

  .composer-configuration > .composer-access-slot {
    flex: none;
    max-width: 40%;
  }

  .composer-configuration > .composer-runner-slot {
    flex: none;
    max-width: 30%;
  }

  .composer-configuration.has-runner-select > .composer-access-slot {
    max-width: 25%;
  }

  .composer-context-button {
    min-height: var(--composer-toolbar-row-height);
  }
}

@media (max-width: 460px) {
  .composer-configuration.has-runner-select {
    --composer-config-gap: 3px;
    --composer-dropdown-trigger-padding: 2px;
    --composer-dropdown-trigger-icon-size: 12px;
  }

  .composer-context-button {
    padding-inline: 2px;
  }

  /* Reserve the action row before typing so adding Send beside Stop never moves the input. */
  .composer-toolbar:has(.composer-fast-badge, .has-runner-select) {
    --composer-send-hint-offset: calc(
      var(--composer-toolbar-row-height) + var(--composer-config-gap)
    );
    flex-wrap: wrap;

    .composer-configuration {
      flex-basis: 100%;
    }

    .composer-context-button {
      margin-inline-start: auto;
    }
  }
}

:global(.composer-mini-popper:not(.composer-model-effort-popper)) {
  --mar-ui-popup-height-cap: 274px;
}
</style>
