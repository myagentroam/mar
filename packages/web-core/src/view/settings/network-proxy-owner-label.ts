import type { ResourceOwnership } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';

export function networkProxyOwnerLabel(
  ownership: ResourceOwnership,
  label?: (owner: ResourceOwnership) => string
): string {
  return ownership.ownerType === 'PERSONAL'
    ? translate('networkProxyManagement.personalOwner')
    : (label?.(ownership) ??
        translate('networkProxyManagement.organizationFallback', {
          id: ownership.ownerOrganizationId
        }));
}
