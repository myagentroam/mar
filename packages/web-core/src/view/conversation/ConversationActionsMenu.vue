<script setup lang="ts">
import OperatorMenuItem from '../workbench/OperatorMenuItem.vue';
// Share conversation commands; only history rows manage directory placement and deletion.
import type { Conversation, ConversationProject } from '@myagentroam/protocol';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';
import type { useConversationPinOrder } from './conversation-pin-order.js';

type Command = (conversation: Conversation) => void;
defineProps<{
  surface: 'title' | 'history';
  conversation: Conversation;
  previous?: Conversation | undefined;
  next?: Conversation | undefined;
  actions: {
    projects: readonly ConversationProject[];
    pins: Pick<ReturnType<typeof useConversationPinOrder>, 'canMove' | 'move'>;
    assistantAvailable: boolean;
    settingsAvailable: boolean;
    isAssistant: (conversation: Conversation) => boolean;
    changeAssistant: Command;
    collaboration: Command;
    settings: Command;
    setConversationPinned: (conversation: Conversation, pinned: boolean) => void;
    schedule: Command;
    editConversationTitle: Command;
    moveConversationToProject: (conversation: Conversation, projectId: string | null) => void;
    createProjectFromHistory: Command;
    deleteConversation: Command;
  };
}>();
</script>
<template>
  <MarDropdownMenu>
    <MarDropdownItem
      v-if="actions.assistantAvailable"
      @click="actions.changeAssistant(conversation)"
    >
      <MarIcon :name="actions.isAssistant(conversation) ? 'agent-session-off' : 'agent-session'" />
      {{
        translate(
          actions.isAssistant(conversation)
            ? 'conversations.unsetAssistant'
            : 'conversations.setAssistant'
        )
      }}</MarDropdownItem
    >
    <MarDropdownItem
      v-if="actions.isAssistant(conversation) && actions.settingsAvailable"
      icon="agent-settings"
      @click="actions.settings(conversation)"
    >
      {{ translate('conversations.assistantSettings') }}
    </MarDropdownItem>
    <MarDropdownItem
      v-if="conversation.agentCollaboration !== undefined && !actions.isAssistant(conversation)"
      icon="agent-collaboration"
      @click="actions.collaboration(conversation)"
    >
      {{ translate('conversations.agentCollaboration') }}
    </MarDropdownItem>
    <template v-if="surface === 'history'">
      <MarDropdownItem
        v-if="!actions.isAssistant(conversation)"
        @click="actions.setConversationPinned(conversation, conversation.pinnedAt === null)"
      >
        <MarIcon :name="conversation.pinnedAt === null ? 'pin' : 'pin-off'" />
        {{
          translate(conversation.pinnedAt === null ? 'conversations.pin' : 'conversations.unpin')
        }}
      </MarDropdownItem>
      <template v-if="actions.pins.canMove(conversation)"
        ><MarDropdownItem
          :disabled="!actions.pins.canMove(previous)"
          @click="actions.pins.move(conversation, previous, 'before')"
          ><MarIcon name="chevron-up" />{{
            translate('generated.workspaceSessionList.moveUp')
          }}</MarDropdownItem
        ><MarDropdownItem
          :disabled="!actions.pins.canMove(next)"
          @click="actions.pins.move(conversation, next, 'after')"
          ><MarIcon name="chevron-down" />{{
            translate('generated.workspaceSessionList.moveDown')
          }}</MarDropdownItem
        ></template
      >
    </template>
    <MarDropdownItem divided @click="actions.schedule(conversation)">
      <MarIcon name="automation" />{{ translate('generated.automation.chatTitle') }}
    </MarDropdownItem>
    <MarDropdownItem @click="actions.editConversationTitle(conversation)"
      ><MarIcon name="edit" />{{ translate('conversations.editTitle') }}</MarDropdownItem
    >
    <OperatorMenuItem
      :list="surface === 'history'"
      :target="{ nodeId: conversation.nodeId, conversationId: conversation.id }"
    />
    <template v-if="surface === 'history'">
      <MarDropdownItem
        v-if="conversation.projectId !== null"
        divided
        @click="actions.moveConversationToProject(conversation, null)"
      >
        <MarIcon name="folder-open" />{{ translate('conversations.moveToUngrouped') }}
      </MarDropdownItem>
      <MarDropdown submenu :persistent="false">
        <MarDropdownItem :divided="conversation.projectId === null" icon="folder">{{
          translate('conversations.moveToProject')
        }}</MarDropdownItem>
        <template #dropdown>
          <MarDropdownMenu>
            <MarDropdownItem
              v-for="project in actions.projects.filter(
                (candidate) => candidate.id !== conversation.projectId
              )"
              :key="project.id"
              @click="actions.moveConversationToProject(conversation, project.id)"
              ><MarIcon name="folder" /><span class="conversation-move-target">{{
                project.name
              }}</span></MarDropdownItem
            >
            <MarDropdownItem @click="actions.createProjectFromHistory(conversation)">
              <MarIcon name="project-add" />{{ translate('conversations.newProject') }}
            </MarDropdownItem>
          </MarDropdownMenu>
        </template>
      </MarDropdown>
      <MarDropdownItem divided danger @click="actions.deleteConversation(conversation)"
        ><MarIcon name="delete" />{{ translate('conversations.delete') }}</MarDropdownItem
      >
    </template>
  </MarDropdownMenu>
</template>
