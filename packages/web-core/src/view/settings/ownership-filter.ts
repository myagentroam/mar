import { computed, ref, watch } from 'vue';

/** Page-local choice only. Preserve the full collection for references, validation and ordering. */
export function createOwnershipFilter(canSelectOrganization: () => boolean) {
  const scopes = computed(() =>
    canSelectOrganization() ? (['PERSONAL', 'ORGANIZATION'] as const) : (['PERSONAL'] as const)
  );
  const scope = ref<'PERSONAL' | 'ORGANIZATION'>('PERSONAL');
  watch(canSelectOrganization, (allowed) => {
    if (!allowed) scope.value = 'PERSONAL';
  });
  function matches(item: { ownership?: { ownerType: string } | undefined }) {
    return (item.ownership?.ownerType ?? 'PERSONAL') === scope.value;
  }
  return { scopes, scope, matches };
}
