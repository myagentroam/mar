<script setup lang="ts">
import { computed } from 'vue';
import { MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { translate as t } from '../../service/locale-preference-service.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
const props = defineProps<{
  app: MiniAppSummary;
  application: boolean;
  shortcuts: boolean;
  update?: string | undefined;
  updateDisabled?: boolean;
}>();
const { pins, busy } = useMiniAppCatalog();
const index = computed(() => pins.value.findIndex((pin) => pin.appId === props.app.appId));
</script>
<template>
  <MarDropdownMenu :aria-label="app.published?.name">
    <template v-if="application && app.published?.app">
      <MarDropdownItem icon="external-link" command="open">{{
        t('miniApps.open')
      }}</MarDropdownItem>
      <MarDropdownItem icon="copy" command="copy">{{ t('miniApps.copyLink') }}</MarDropdownItem>
    </template>
    <MarDropdownItem
      v-if="application && shortcuts"
      :divided="!!app.published?.app"
      icon="keyboard"
      command="shortcut"
      >{{ t('keyboardShortcuts.configure') }}</MarDropdownItem
    >
    <MarDropdownItem icon="settings" command="settings">{{
      t('miniApps.settings')
    }}</MarDropdownItem>
    <MarDropdownItem v-if="update" icon="upload" command="update" :disabled="updateDisabled">{{
      t('miniApps.applyUpdate', { version: update })
    }}</MarDropdownItem>
    <MarDropdownItem icon="info" command="details">{{
      t(application ? 'miniApps.details' : 'miniApps.extensionDetails')
    }}</MarDropdownItem>
    <template v-if="application">
      <template v-if="index >= 0 && pins.length > 1">
        <MarDropdownItem
          divided
          icon="arrow-up"
          command="earlier"
          :disabled="busy || index === 0"
          >{{ t('miniApps.pinEarlier') }}</MarDropdownItem
        >
        <MarDropdownItem
          icon="arrow-down"
          command="later"
          :disabled="busy || index === pins.length - 1"
          >{{ t('miniApps.pinLater') }}</MarDropdownItem
        >
      </template>
      <MarDropdownItem
        :divided="index < 0 || pins.length < 2"
        command="pin"
        :icon="app.pinOrder === null ? 'pin' : 'pin-off'"
        :disabled="busy"
        >{{ t(app.pinOrder === null ? 'miniApps.pin' : 'miniApps.unpin') }}</MarDropdownItem
      >
    </template>
  </MarDropdownMenu>
</template>
