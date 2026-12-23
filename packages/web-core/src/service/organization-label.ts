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
