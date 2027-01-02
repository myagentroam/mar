<script setup lang="ts">
import OperatorMenuItem from '../workbench/OperatorMenuItem.vue';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import type { Session } from '../../model/workbench.js';
import { translate } from '../../service/locale-preference-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import SessionNavigationMenu from '../session/SessionNavigationMenu.vue';

const props = defineProps<{
  session: Session;
  nodeId?: string | undefined;
  listContext?: { sessions: readonly Session[]; canDelete: boolean };
  canNavigate: boolean;
  automationEnabled?: boolean;
  hasUpcomingAutomation?: boolean;
  collaborationEnabled?: boolean;
  navigationDisabled: boolean;
  mutating: boolean;
}>();
const emit = defineEmits<{
  open: [sessionId: string, destination: 'aside' | 'main'];
  pin: [pinned: boolean];
  movePin: [direction: 'up' | 'down'];
  rename: [];
  dialog: [kind: 'share' | 'prompt' | 'schedule'];
  delete: [];
}>();

function canMove(sessions: readonly Session[], direction: 'up' | 'down'): boolean {
  const authoritative =
    direction === 'up' ? props.session.canMovePinUp : props.session.canMovePinDown;
  if (authoritative !== undefined) return authoritative;
  const pinned = sessions.filter((session) => session.pinOrder != null);
  const index = pinned.findIndex((session) => session.id === props.session.id);
  return index >= 0 && (direction === 'up' ? index > 0 : index < pinned.length - 1);
}
</script>

<template>
  <SessionNavigationMenu
    :session-id="session.id"
    :can-navigate="listContext !== undefined && canNavigate"
    :navigation-disabled="navigationDisabled"
    @open="(id, destination) => emit('open', id, destination)"
  >
    <template #actions>
      <template v-if="listContext">
        <MarDropdownItem
          v-if="session.pinOrder == null"
          :disabled="mutating"
          @click="emit('pin', true)"
        >
          <MarIcon name="pin" />{{ translate('generated.workspaceSessionList.pin') }}
        </MarDropdownItem>
        <template v-else>
          <MarDropdownItem
            :disabled="mutating || hasUpcomingAutomation"
            @click="emit('pin', false)"
          >
            <MarIcon name="pin-off" />{{ translate('generated.workspaceSessionList.unpin') }}
          </MarDropdownItem>
          <MarDropdownItem
            :disabled="mutating || !canMove(listContext.sessions, 'up')"
            @click="emit('movePin', 'up')"
          >
            <MarIcon name="chevron-up" />{{ translate('generated.workspaceSessionList.moveUp') }}
          </MarDropdownItem>
          <MarDropdownItem
            :disabled="mutating || !canMove(listContext.sessions, 'down')"
            @click="emit('movePin', 'down')"
          >
            <MarIcon name="chevron-down" />{{
              translate('generated.workspaceSessionList.moveDown')
            }}
          </MarDropdownItem>
        </template>
      </template>
      <MarDropdownItem divided :disabled="mutating" @click="emit('dialog', 'share')">
        <MarIcon name="share" />{{ translate('sessionShare.title') }}
      </MarDropdownItem>
      <MarDropdownItem :disabled="mutating" @click="emit('rename')">
        <MarIcon name="edit" />{{ translate('generated.workspaceSessionList.rename') }}
      </MarDropdownItem>
      <MarDropdownItem
        v-if="canNavigate && collaborationEnabled"
        :disabled="navigationDisabled"
        command="collaboration"
      >
        <MarIcon name="collaboration-network" />{{ translate('collaboration.entry') }}
      </MarDropdownItem>
      <MarDropdownItem
        v-if="session.runtime?.capabilities?.includes('session.prompt')"
        :disabled="mutating"
        @click="emit('dialog', 'prompt')"
      >
        <MarIcon name="document" />{{ translate('generated.sessionPrompt.title') }}
      </MarDropdownItem>
      <MarDropdownItem
        v-if="automationEnabled && session.externalSessionId"
        :disabled="mutating"
        @click="emit('dialog', 'schedule')"
      >
        <MarIcon name="automation" />{{ translate('generated.automation.title') }}
      </MarDropdownItem>
      <OperatorMenuItem
        v-if="nodeId && session.runner === 'mar-agent'"
        :list="!!listContext"
        :target="{ nodeId, sessionId: session.id, workspaceId: session.workspaceId }"
      />
    </template>
    <template #destructive>
      <MarDropdownItem
        v-if="listContext?.canDelete"
        danger
        :disabled="mutating"
        divided
        @click="emit('delete')"
      >
        <MarIcon name="delete" />{{ translate('generated.workspaceSessionList.delete') }}
      </MarDropdownItem>
    </template>
  </SessionNavigationMenu>
</template>
