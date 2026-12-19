<script setup lang="ts">
import { computed, useTemplateRef } from 'vue';
import { isConversationAutomationScope } from '@myagentroam/protocol';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { readOverflowText } from '@myagentroam/mar-ui/tooltip';
import { translate } from '../../service/locale-preference-service.js';
import type {
  AutomationCardSummary,
  AutomationSessionScope
} from '../../service/automation-client.js';
import { managementDateTime } from '../../util/time-presentation.js';

// Presents one summary and emits navigation or task actions; it does not fetch or mutate a task.
const props = defineProps<{ task: AutomationCardSummary }>();
const emit = defineEmits<{
  edit: [];
  history: [];
  openTarget: [target: AutomationSessionScope];
}>();
const msg = (key: string, args?: Record<string, string>) =>
  translate(`generated.automation.${key}`, args);
const titleAction = useTemplateRef<InstanceType<typeof MarButton>>('titleAction');
const title = useTemplateRef<HTMLElement>('title');
const preview = useTemplateRef<HTMLElement>('preview');
const workspaceLabel = useTemplateRef<HTMLElement>('workspaceLabel');
const sessionLabel = useTemplateRef<HTMLElement>('sessionLabel');
const chat = computed(() => isConversationAutomationScope(props.task.workspaceId));
const session = computed(() =>
  props.task.targetKind === 'existing' || props.task.targetKind === 'conversation'
    ? props.task.sessionId
    : null
);
const targetLabel = computed(() =>
  session.value !== null
    ? (props.task.sessionTitle ??
      (props.task.targetKind === 'conversation' ? msg('openChat') : session.value))
    : msg(props.task.targetKind === 'newSession' ? 'newSession' : 'unbound')
);
const sessionTarget = computed<AutomationSessionScope | undefined>(() => {
  const { offline, nodeId, workspaceId } = props.task;
  const sessionId = session.value;
  if (!offline && sessionId !== null) return { nodeId, workspaceId, sessionId };
});
const repeatedSessionTitle = computed(
  () => sessionTarget.value !== undefined && targetLabel.value === props.task.name
);
const sessionActionLabel = computed(() =>
  props.task.targetKind === 'conversation'
    ? msg('openChat')
    : msg('openTaskSession', { name: targetLabel.value })
);
const state = computed(() => {
  const { offline, targetKind, enabled, nextRunAt } = props.task;
  if (offline) return 'offline';
  if (targetKind === 'unbound') return 'unbound';
  if (!enabled) return 'paused';
  return nextRunAt === null && !props.task.webhookEnabled ? 'finished' : 'enabled';
});
// Green marks an enabled schedule, not an active or successful execution.
const stateTagTypes = {
  enabled: 'success',
  paused: 'info',
  finished: 'info',
  offline: 'warning',
  unbound: 'warning'
} as const;
const nextRun = computed(() => {
  const timestamp = props.task.nextRunAt;
  if (timestamp === null) return undefined;
  // The card summarizes the schedule to the minute; keep the exact machine-readable time.
  return {
    label: managementDateTime(timestamp).slice(0, -3),
    iso: new Date(timestamp).toISOString()
  };
});
const previewTooltip = () => {
  const element = preview.value;
  return element && element.scrollHeight > element.clientHeight
    ? props.task.objectivePreview
    : undefined;
};

function openSession(): void {
  const target = sessionTarget.value;
  if (target) emit('openTarget', target);
}

function onCardClick(event: MouseEvent): void {
  if ((event.target as Element).closest('button')) return;
  const card = event.currentTarget as HTMLElement;
  const selection = card.ownerDocument.getSelection();
  if (
    selection?.rangeCount &&
    !selection.isCollapsed &&
    selection.getRangeAt(0).intersectsNode(card)
  )
    return;
  titleAction.value?.focus({ preventScroll: true });
  emit('edit');
}
</script>

<template>
  <li class="card card--interactive" @click="onCardClick">
    <article class="card-layout">
      <header class="card-heading">
        <h3>
          <MarButton
            ref="titleAction"
            class="card-title-action"
            aria-haspopup="dialog"
            v-tooltip="() => readOverflowText(title)"
            text
            @click="emit('edit')"
          >
            <span ref="title" class="clip">{{ task.name }}</span>
          </MarButton>
        </h3>
        <div class="card-context">
          <span class="card-source" :class="{ 'card-source--chat': chat }"
            ><MarIcon :size="14" :name="chat ? 'conversation' : 'terminal'" />{{
              msg(chat ? 'chatSource' : 'workSource')
            }}</span
          >
          <span
            v-if="!chat"
            ref="workspaceLabel"
            v-tooltip="() => readOverflowText(workspaceLabel)"
            class="clip"
          >
            {{ '· ' + task.nodeName + ' · ' + task.workspaceName }}
          </span>
          <MarButton
            v-if="sessionTarget"
            class="card-session-action"
            :aria-label="sessionActionLabel"
            v-tooltip="
              () => (repeatedSessionTitle ? sessionActionLabel : readOverflowText(sessionLabel))
            "
            text
            icon="external-link"
            @click="openSession"
          >
            <span v-if="!repeatedSessionTitle" ref="sessionLabel" class="clip">{{
              targetLabel
            }}</span>
          </MarButton>
          <span
            v-else
            ref="sessionLabel"
            v-tooltip="() => readOverflowText(sessionLabel)"
            class="clip"
            >{{ targetLabel }}</span
          >
        </div>
      </header>

      <p v-if="task.objectivePreview" ref="preview" v-tooltip="previewTooltip" class="objective">
        {{ task.objectivePreview }}
      </p>

      <dl class="card-schedule">
        <div>
          <dt>{{ msg(task.webhookEnabled && !nextRun ? 'triggerSource' : 'nextRun') }}</dt>
          <dd>
            <time v-if="nextRun" class="next-run" :datetime="nextRun.iso">
              {{ nextRun.label }}
            </time>
            <span v-else class="no-upcoming">{{
              msg(task.enabled && task.webhookEnabled ? 'waitingWebhook' : 'noUpcoming')
            }}</span>
          </dd>
        </div>
        <div v-if="nextRun && task.webhookEnabled">
          <dt>{{ msg('triggerSource') }}</dt>
          <dd>Webhook</dd>
        </div>
        <div class="schedule-state">
          <dt class="state-label">{{ msg('historyStatus') }}</dt>
          <dd>
            <MarTag class="state-tag" :type="stateTagTypes[state]">{{ msg(state) }}</MarTag>
          </dd>
        </div>
        <div class="card-meta">
          <dt>{{ msg('owner') }}</dt>
          <dd>{{ task.ownerName ?? msg('notRecorded') }}</dd>
        </div>
      </dl>

      <footer class="card-actions">
        <MarButton link icon="clock" @click="emit('history')">{{ msg('history') }}</MarButton>
      </footer>
    </article>
  </li>
</template>

<style scoped>
.card {
  container: schedule-card / inline-size;
  min-inline-size: 0;
  padding: 1rem;
  background: var(--mar-bg-panel);
  border: 1px solid color-mix(in srgb, var(--mar-border-subtle) 48%, var(--mar-bg-panel));
  border-radius: var(--mar-radius-surface);
}
.card--interactive {
  cursor: pointer;
}
@media (hover: hover) {
  .card--interactive:hover:not(:has(.card-session-action:hover)) {
    background: color-mix(in srgb, var(--mar-bg-panel), var(--mar-fill-row-hover) 34%);
  }
}
.card:has(.card-title-action:focus-visible:not(:where([data-mar-quiet-focus]))) {
  outline: 2px solid var(--mar-control-focus);
  outline-offset: 2px;
}
.card-layout {
  display: grid;
  min-block-size: 100%;
  grid-template-areas: 'heading' 'objective' 'schedule' 'actions';
  gap: 0.5rem 1.125rem;
}
.card-heading {
  grid-area: heading;
  min-inline-size: 0;
}
h3 {
  margin: 0;
  font-size: var(--mar-font-size-title);
  font-weight: 600;
  line-height: 1.35;
}
.card-title-action,
.card-session-action {
  max-inline-size: 100%;
  padding: 0;
  border: 0;
  font: inherit;
  letter-spacing: inherit;
  text-align: start;
}
.card-title-action {
  display: block;
  color: inherit;
}
.card-context {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  margin-block-start: 0.25rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.card-source--chat {
  color: var(--mar-link-text);
}
.card-source {
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  white-space: nowrap;
}
.card-source--chat + .card-session-action {
  flex-shrink: 1;
  max-inline-size: 100%;
}
.card-context > * {
  min-inline-size: 0;
}
.card-session-action {
  flex-shrink: 0;
  max-inline-size: 48%;
  --mar-ui-button-hover-bg: transparent;
  --mar-ui-button-active-bg: transparent;
  --mar-ui-button-hover-fg: var(--mar-text-primary);
  color: var(--mar-text-secondary);
}
.card-session-action :deep(.mar-ui-button__label) {
  min-inline-size: 0;
}
.card-title-action:focus-visible {
  outline: none;
}
p {
  margin: 0;
}
.clip {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.objective {
  grid-area: objective;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-clamp: 2;
  overflow: clip;
  overflow-wrap: anywhere;
  white-space: pre-line;
  color: var(--mar-text-secondary);
}
.card-schedule {
  grid-area: schedule;
  display: grid;
  align-content: start;
  gap: 0.25rem;
  margin: 0;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.card-meta {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  color: var(--mar-text-muted);
  gap: 0.125rem 0.5rem;
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.next-run,
.no-upcoming {
  display: block;
  line-height: calc(var(--mar-font-size-title) * 1.2);
}
.next-run {
  font-variant-numeric: tabular-nums;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-title);
  font-weight: 600;
}
.no-upcoming {
  color: var(--mar-text-muted);
}
.schedule-state .state-tag {
  white-space: normal;
}
.state-label {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.card-layout .card-actions {
  grid-area: actions;
  display: flex;
  align-self: end;
  min-inline-size: 0;
  flex-wrap: wrap;
}
.card-actions .mar-ui-button {
  min-height: var(--mar-compact-control-size);
  padding-inline: 2px;
}
@container schedule-card (inline-size >= 23rem) {
  .card-layout {
    grid-template-areas: 'heading schedule' 'objective schedule' 'actions schedule';
    grid-template-columns: minmax(0, 1fr) minmax(0, 34%);
    grid-template-rows: auto 1fr auto;
  }
}
</style>
