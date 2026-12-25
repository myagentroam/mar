/** EE owns the mapping from identity to available views, not resource authorization. */
interface ManagementContext {
  edition: 'COMMUNITY' | 'ENTERPRISE';
  role: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
}
export function canSelectOrganization(context: ManagementContext) {
  return (
    context.edition === 'ENTERPRISE' && (context.role === 'ADMIN' || context.role === 'ORG_ADMIN')
  );
}
export function managementScopes(context: ManagementContext, registry = false) {
  if (!canSelectOrganization(context)) return ['PERSONAL'] as const;
  return registry && context.role === 'ADMIN'
    ? (['PERSONAL', 'ORGANIZATION', 'ALL'] as const)
    : (['PERSONAL', 'ORGANIZATION'] as const);
}
