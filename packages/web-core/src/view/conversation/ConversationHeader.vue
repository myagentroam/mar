<script setup lang="ts">
import '../session/runner-brand-icon.css';
import { MarDropdown } from '@myagentroam/mar-ui/dropdown';
import { computed } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import type { RunnerId, Session } from '../../model/workbench.js';
import { sessionIsDraft } from '../../util/session-presentation.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import {
  shortcutKeyLabel,
  shortcutTooltip,
  workspaceKeys
} from '../../service/console-shortcut-keys.js';
import SessionNavigationMenu from '../session/SessionNavigationMenu.vue';

const props = defineProps<{
  readonly offline?: boolean;
  readonly pane?: 'main' | 'aside';
  readonly session: Session | undefined;
  readonly runner: RunnerId;
  readonly filesReady: boolean;
  readonly terminalReady: boolean;
  readonly asideReady?: boolean;
  readonly asideControls?: string | undefined;
  readonly asideExpanded?: boolean;
  readonly asideDisabled?: boolean;
  readonly currentHistorySearchReady?: boolean | undefined;
  readonly contentSearchReady: boolean;
  readonly runnerIcon: (runner: RunnerId) => string;
  readonly sessionTitle: (session: Session) => string;
}>();

const emit = defineEmits<{
  openSurface: [surface: 'sessions' | 'inspector' | 'terminal'];
  openHistorySearch: [];
  openCollaboration: [sessionId: string];
}>();
// Workspace navigation belongs to Main; Aside already has its own outer tab bar.
const showWorkspaceNavigation = computed(() => props.pane !== 'aside');
const title = computed(() =>
  props.session && !sessionIsDraft(props.session)
    ? props.sessionTitle(props.session)
    : translate('generated.conversationHeader.newSession2')
);
const historySearchLabel = computed(() => translate('generated.conversationHeader.findInSession'));
const asideLabel = computed(() =>
  props.asideExpanded
    ? translate('generated.conversationHeader.collapseAside')
    : translate('generated.conversationHeader.openAside')
);
</script>

<template>
  <header
    :class="['conversation-header', { 'conversation-header-draft': sessionIsDraft(session) }]"
  >
    <div class="conversation-header-title" role="heading" aria-level="2">
      <MarDropdown
        v-if="session && !sessionIsDraft(session) && !offline"
        :key="session.id"
        class="conversation-title-dropdown"
        popper-class="conversation-title-menu"
        placement="bottom-start"
        trigger="click"
        @command="$event === 'collaboration' && emit('openCollaboration', session.id)"
      >
        <button
          v-tooltip="sessionTitle(session)"
          type="button"
          class="conversation-title-button conversation-title-row mar-icon-action"
        >
          <img
            :src="runnerIcon(session.runner)"
            :data-runner="session.runner"
            alt=""
            aria-hidden="true"
            class="mar-runner-brand-icon conversation-title-runner-icon"
          />
          <span class="conversation-title-text">{{ sessionTitle(session) }}</span>
          <MarIcon name="chevron-down" aria-hidden="true" />
        </button>
        <template #dropdown>
          <slot name="session-menu" :session="session">
            <SessionNavigationMenu :session-id="session.id" :can-navigate="false" />
          </slot>
        </template>
      </MarDropdown>
      <span v-else class="conversation-title-row">
        <img
          :src="runnerIcon(session?.runner ?? runner)"
          :data-runner="session?.runner ?? runner"
          alt=""
          aria-hidden="true"
          class="mar-runner-brand-icon conversation-title-runner-icon"
        />
        <span
          class="conversation-title-text"
          v-tooltip="{
            content: offline ? title : translate('generated.conversationHeader.newSession'),
            touch: true
          }"
        >
          {{ title }}
        </span>
      </span>
    </div>
    <div
      v-if="!offline"
      class="conversation-header-tools"
      role="group"
      :aria-label="translate('generated.conversationHeader.workspaceTools')"
    >
      <button
        v-if="showWorkspaceNavigation"
        class="mar-icon-button mar-icon-action conversation-header-tool conversation-header-tool-mobile-only"
        type="button"
        v-tooltip="translate('generated.conversationHeader.openSessionList')"
        :aria-label="translate('generated.conversationHeader.openSessionList')"
        @click="emit('openSurface', 'sessions')"
      >
        <MarIcon name="queue" />
      </button>
      <button
        v-if="showWorkspaceNavigation && currentHistorySearchReady"
        type="button"
        class="mar-icon-button mar-icon-action conversation-header-tool"
        v-tooltip="shortcutTooltip(historySearchLabel, workspaceKeys.currentSessionFind)"
        :aria-label="historySearchLabel"
        :aria-keyshortcuts="
          workspaceKeys.currentSessionFind.map((key) => shortcutKeyLabel(key, true)).join(' ')
        "
        @click="emit('openHistorySearch')"
      >
        <MarIcon name="search" />
      </button>
      <slot
        v-if="session && !sessionIsDraft(session)"
        name="collaboration"
        :session-id="session.id"
      />
      <button
        v-if="showWorkspaceNavigation && (asideReady || filesReady || terminalReady)"
        class="mar-icon-button mar-icon-action mar-icon-action--panel-toggle conversation-header-tool"
        :class="{ 'conversation-header-tool-mobile-only': !asideControls }"
        type="button"
        v-tooltip="asideLabel"
        :aria-label="asideLabel"
        :aria-expanded="asideControls ? asideExpanded : undefined"
        :aria-controls="asideControls"
        :disabled="asideDisabled"
        @click="emit('openSurface', 'inspector')"
      >
        <MarIcon :name="asideExpanded ? 'panel-right-expanded' : 'panel-right'" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.conversation-title-runner-icon {
  width: 1rem;
  height: 1rem;
}
</style>
<style scoped src="./conversation-header.css"></style>
