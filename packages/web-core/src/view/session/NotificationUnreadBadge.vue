<script setup lang="ts">
import './session-markers.css';
import { translate } from '../../service/locale-preference-service.js';
import { unreadLabelKey, type NotificationUnreadKind } from '../../util/notification-unread.js';

defineProps<{ readonly kind: NotificationUnreadKind | undefined }>();
</script>

<template>
  <span
    v-if="kind"
    class="mar-unread-label"
    :data-tone="kind === 'urgent' ? 'danger' : kind === 'unread' ? undefined : 'warning'"
  >
    <span v-if="kind !== 'unread'" class="mar-unread-context">{{
      translate(unreadLabelKey('unread'))
    }}</span>
    <span class="mar-unread-text">{{ translate(unreadLabelKey(kind)) }}</span>
  </span>
</template>
