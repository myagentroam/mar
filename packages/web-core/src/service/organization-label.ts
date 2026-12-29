export interface OrganizationSummary {
  readonly id: number;
  readonly name: string;
  readonly parentOrganizationId: number | null;
}

export function organizationPath(
  organizations: readonly OrganizationSummary[],
  organizationId: number
): string {
  const byId = new Map(organizations.map((organization) => [organization.id, organization]));
  const visited = new Set<number>();
  const names: string[] = [];
  let current = byId.get(organizationId);
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    names.unshift(current.name);
    current =
      current.parentOrganizationId === null ? undefined : byId.get(current.parentOrganizationId);
  }
  return names.join(' / ');
}

export function organizationDisplayLabel(
  organizations: readonly OrganizationSummary[],
  organizationId: number
): string {
  return organizationPath(organizations, organizationId) || String(organizationId);
}

export interface OrganizationCascaderOption {
  readonly value: number;
  readonly label: string;
  readonly children: readonly OrganizationCascaderOption[];
}

export function organizationCascaderOptions(
  organizations: readonly OrganizationSummary[]
): readonly OrganizationCascaderOption[] {
  const organizationsById = new Map<number, OrganizationSummary>();
  for (const organization of organizations)
    if (!organizationsById.has(organization.id))
      organizationsById.set(organization.id, organization);
  const optionsById = new Map(
    [...organizationsById.values()].map((organization) => [
      organization.id,
      {
        value: organization.id,
        label: organization.name,
        children: [] as OrganizationCascaderOption[]
      }
    ])
  );
  const roots: OrganizationCascaderOption[] = [];
  for (const organization of organizationsById.values()) {
    const option = optionsById.get(organization.id)!;
    const parent =
      organization.parentOrganizationId === null
        ? undefined
        : optionsById.get(organization.parentOrganizationId);
    if (parent !== undefined && !organizationHasCyclicParent(organization, organizationsById))
      parent.children.push(option);
    else roots.push(option);
  }
  return roots;
}

function organizationHasCyclicParent(
  organization: OrganizationSummary,
  organizationsById: ReadonlyMap<number, OrganizationSummary>
): boolean {
  const visited = new Set<number>([organization.id]);
  let parentOrganizationId = organization.parentOrganizationId;
  while (parentOrganizationId !== null) {
    if (visited.has(parentOrganizationId)) return true;
    visited.add(parentOrganizationId);
    parentOrganizationId =
      organizationsById.get(parentOrganizationId)?.parentOrganizationId ?? null;
  }
  return false;
}
