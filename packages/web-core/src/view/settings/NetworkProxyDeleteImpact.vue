<script setup lang="ts">
import type { NetworkProxyImpact } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{ name: string; impact: NetworkProxyImpact }>();
const groups = (['MODEL', 'CREDENTIAL', 'CONNECTOR'] as const)
  .map((type) => ({ type, count: props.impact.items.filter((item) => item.type === type).length }))
  .filter((group) => group.count);
</script>
<template>
  <div class="proxy-impact">
    <div>
      {{
        translate('networkProxyManagement.removeConfirm', { name, count: impact.referenceCount })
      }}
    </div>
    <dl v-if="groups.length > 1">
      <div v-for="group in groups" :key="group.type">
        <dt>{{ translate('networkProxyManagement.' + group.type) }}</dt>
        <dd>{{ group.count }}</dd>
      </div>
    </dl>
    <p v-else-if="groups[0]">
      {{ translate('networkProxyManagement.kind') }}：{{
        translate('networkProxyManagement.' + groups[0].type)
      }}
    </p>
    <p>{{ translate('networkProxyManagement.removeEffect') }}</p>
  </div>
</template>
<style scoped>
.proxy-impact {
  display: grid;
  gap: 12px;
  overflow-wrap: anywhere;
  line-height: 1.5;
}
dl,
p,
dd {
  margin: 0;
}
dl {
  padding-block: 6px;
  border-block: 1px solid var(--mar-border-subtle);
}
dl > div {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding-block: 3px;
}
dd {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
</style>
