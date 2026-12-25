import { computed, ref, watch } from 'vue';
import { managementScopes } from './management-scopes.js';
import {
  organizationCascaderOptions,
  organizationDisplayLabel,
  resourceEditBody,
  type OrganizationSummary
} from './enterprise-management-service.js';
import {
  managementUrlValues,
  replaceManagementUrlValues
} from '@myagentroam/web-core/management-url';
import { translate } from './locale-preference-service.js';
import type { ResourceRow } from '@myagentroam/web-core/resource-management';
export type ResourceOwnership =
  | { ownerType: 'PERSONAL'; ownerUserId: number }
  | { ownerType: 'ORGANIZATION'; ownerOrganizationId: number };
export type EnterpriseResourceRow = ResourceRow<ResourceOwnership>;
export interface ResourceOwnerUser {
  enabled: boolean;
  nickname?: string | null;
  email?: string | null;
  id: number;
  username: string;
  organizationId: number;
}
/** A failed directory must not hide existing grants or look like an empty search. */
export async function readGrantUsers(request: <T>(path: string, init?: RequestInit) => Promise<T>) {
  try {
    return (await request<{ users: readonly ResourceOwnerUser[] }>('/api/enterprise/users')).users;
  } catch {
    return null;
  }
}

/** Keep the full directory for existing grants. Only new choices exclude suspended users. */
export function grantUserOptions(
  users: readonly ResourceOwnerUser[],
  organizations: readonly OrganizationSummary[]
) {
  return users
    .filter((user) => user.enabled !== false)
    .map((user) => ({
      id: user.id,
      label: [
        user.username,
        user.nickname,
        user.email,
        organizationDisplayLabel(organizations, user.organizationId)
      ]
        .filter(Boolean)
        .join(' · ')
    }));
}
// Restore only IDs accepted by the paged directory; invalid links must not break refresh.
function ownerFilterId(value: string | undefined): number | undefined {
  if (!value || !/^[1-9]\d*$/u.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}
export function createResourceOwnershipService(
  request: <T>(path: string, init?: RequestInit) => Promise<T>,
  context: () => {
    edition: 'COMMUNITY' | 'ENTERPRISE';
    role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
    resourceType: 'NODE' | 'WORKSPACE';
  }
) {
  const organizations = ref<readonly OrganizationSummary[]>([]);
  const users = ref<readonly ResourceOwnerUser[]>([]);
  const editOrganizationId = ref<number>();
  const registrationOwner = ref<'PERSONAL' | number>('PERSONAL');
  const path = (id: number) => organizationDisplayLabel(organizations.value, id);
  const organizationOptions = computed(() => organizationCascaderOptions(organizations.value));
  const registrationOwnerOptions = computed(() => [
    {
      value: 'PERSONAL' as const,
      label: translate('generated.resourceSharingPage.personal5'),
      children: []
    },
    ...organizationOptions.value
  ]);
  const ownerType = ref<'' | 'PERSONAL' | 'ORGANIZATION'>('');
  const ownerOrganizationId = ref<number>();
  const ownerUserId = ref<number>();
  const urlNamespace = context().resourceType === 'NODE' ? 'nodes' : 'workspaces';
  const scopes = computed(() => managementScopes(context(), true));
  const initialFilters = managementUrlValues(urlNamespace, [
    'scope',
    'ownerType',
    'organization',
    'ownerUser'
  ]);
  const scope = ref(scopes.value.find((item) => item === initialFilters.scope) ?? 'PERSONAL');
  watch(scopes, (options) => {
    if (!options.some((item) => item === scope.value)) scope.value = 'PERSONAL';
  });
  const effectiveType = computed(() => (scope.value === 'ALL' ? ownerType.value : scope.value));
  watch(scope, () => {
    ownerType.value = '';
    ownerOrganizationId.value = undefined;
    ownerUserId.value = undefined;
  });
  if (
    scope.value === 'ALL' &&
    (initialFilters.ownerType === 'PERSONAL' || initialFilters.ownerType === 'ORGANIZATION')
  )
    ownerType.value = initialFilters.ownerType;
  if (effectiveType.value === 'ORGANIZATION')
    ownerOrganizationId.value = ownerFilterId(initialFilters.organization);
  if (scope.value === 'ALL' && effectiveType.value === 'PERSONAL')
    ownerUserId.value = ownerFilterId(initialFilters.ownerUser);
  // A personal fallback must not leave a broader scope in a copied or reloaded link.
  watch(
    [scope, ownerType, ownerOrganizationId, ownerUserId],
    () =>
      replaceManagementUrlValues(urlNamespace, {
        scope: scope.value === 'PERSONAL' ? undefined : scope.value,
        ownerType: ownerType.value || undefined,
        organization: ownerOrganizationId.value,
        ownerUser: ownerUserId.value
      }),
    { immediate: scope.value === 'PERSONAL' && Object.keys(initialFilters).length > 0 }
  );
  watch(ownerType, (value) => {
    if (value === 'PERSONAL') ownerOrganizationId.value = undefined;
    else if (value === 'ORGANIZATION') ownerUserId.value = undefined;
    else {
      ownerOrganizationId.value = undefined;
      ownerUserId.value = undefined;
    }
  });
  const ownerUserOptions = computed(() =>
    users.value.map((user) => ({ value: user.id, label: user.username }))
  );
  function ownershipTypeLabel(ownership: ResourceOwnership): string {
    return ownership.ownerType === 'PERSONAL'
      ? translate('generated.resourceSharingPage.personal2')
      : translate('generated.resourceSharingPage.organization');
  }
  function ownershipTypeTag(ownership: ResourceOwnership): 'primary' | 'info' {
    return ownership.ownerType === 'PERSONAL' ? 'info' : 'primary';
  }
  function ownerLabel(ownership: ResourceOwnership, ownerUsername?: string): string {
    return ownership.ownerType === 'PERSONAL'
      ? (ownerUsername ?? translate('generated.resourceSharingPage.personal'))
      : path(ownership.ownerOrganizationId);
  }

  async function load() {
    if (scopes.value.length === 1) {
      organizations.value = [];
      users.value = [];
      return;
    }
    const [organizationResult, userResult] = await Promise.all([
      request<{ organizations: readonly OrganizationSummary[] }>('/api/organizations').catch(
        () => ({ organizations: [] })
      ),
      request<{ users: readonly ResourceOwnerUser[] }>('/api/enterprise/users').catch(() => ({
        users: []
      }))
    ]);
    organizations.value = organizationResult.organizations;
    users.value = userResult.users;
  }
  function matches(row: EnterpriseResourceRow): boolean {
    if (effectiveType.value && row.ownership.ownerType !== effectiveType.value) return false;
    if (
      ownerType.value !== 'PERSONAL' &&
      ownerOrganizationId.value !== undefined &&
      (row.ownership.ownerType !== 'ORGANIZATION' ||
        row.ownership.ownerOrganizationId !== ownerOrganizationId.value)
    )
      return false;
    if (
      ownerType.value === 'PERSONAL' &&
      ownerUserId.value !== undefined &&
      (row.ownership.ownerType !== 'PERSONAL' || row.ownership.ownerUserId !== ownerUserId.value)
    )
      return false;
    return true;
  }
  function prepareEdit(row: EnterpriseResourceRow) {
    editOrganizationId.value =
      row.ownership.ownerType === 'ORGANIZATION' ? row.ownership.ownerOrganizationId : undefined;
  }
  function editBody(row: EnterpriseResourceRow, displayName: string) {
    return resourceEditBody({
      resourceType: row.resourceType,
      displayName,
      ownership: row.ownership,
      ...(editOrganizationId.value === undefined
        ? {}
        : { ownerOrganizationId: editOrganizationId.value })
    });
  }
  function registrationBody(displayName: string) {
    return typeof registrationOwner.value === 'number'
      ? {
          displayName,
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: registrationOwner.value }
        }
      : { displayName };
  }
  return {
    scopes,
    scope,
    effectiveType,
    organizations,
    users,
    organizationOptions,
    registrationOwnerOptions,
    ownerUserOptions,
    ownerType,
    ownerOrganizationId,
    ownerUserId,
    registrationOwner,
    editOrganizationId,
    load,
    matches,
    prepareEdit,
    editBody,
    registrationBody,
    typeLabel: (row: EnterpriseResourceRow) => ownershipTypeLabel(row.ownership),
    typeTag: (row: EnterpriseResourceRow) => ownershipTypeTag(row.ownership),
    label: (row: EnterpriseResourceRow) => ownerLabel(row.ownership, row.ownerUsername)
  };
}
