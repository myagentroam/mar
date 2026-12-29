export type EnterpriseRole = 'ADMIN' | 'ORG_ADMIN' | 'MEMBER';

export function roleLabel(role: EnterpriseRole): string {
  return role === 'ADMIN'
    ? translate('generated.enterpriseManagementService.systemAdministrator')
    : role === 'ORG_ADMIN'
      ? translate('generated.enterpriseManagementService.organizationAdministrator')
      : translate('generated.enterpriseManagementService.member');
}

export interface EnterpriseCapability {
  readonly edition: 'COMMUNITY' | 'ENTERPRISE';
  readonly licenseState: 'COMMUNITY' | 'ENTERPRISE_VALID' | 'ENTERPRISE_FROZEN';
  readonly role: EnterpriseRole | null;
  readonly organizationId?: number | null;
  readonly managementWritable: boolean;
}

export {
  organizationCascaderOptions,
  type OrganizationCascaderOption,
  organizationPath,
  organizationDisplayLabel,
  type OrganizationSummary
} from '@myagentroam/web-core/organization-label';

export type ResourceOwnership =
  | { readonly ownerType: 'PERSONAL'; readonly ownerUserId: number }
  | { readonly ownerType: 'ORGANIZATION'; readonly ownerOrganizationId: number };

export function resourceEditBody(input: {
  readonly resourceType: 'NODE' | 'WORKSPACE';
  readonly displayName: string;
  readonly ownership: ResourceOwnership;
  readonly ownerOrganizationId?: number;
}): { readonly displayName: string | null; readonly ownership?: ResourceOwnership } {
  const displayName = input.displayName.trim();
  return {
    displayName: input.resourceType === 'NODE' && displayName === '' ? null : displayName,
    ...(input.ownership.ownerType === 'ORGANIZATION' &&
    input.ownerOrganizationId !== undefined &&
    input.ownerOrganizationId !== input.ownership.ownerOrganizationId
      ? {
          ownership: {
            ownerType: 'ORGANIZATION' as const,
            ownerOrganizationId: input.ownerOrganizationId
          }
        }
      : {})
  };
}

export interface OAuthProviderDraft {
  providerKey: string;
  callbackUri: string;
  name: string;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  scopes: string[];
  pkceMode: 'REQUIRED' | 'SUPPORTED' | 'DISABLED';
  tokenAuthMethod: 'client_secret_basic' | 'client_secret_post' | 'client_secret_json';
  autoProvisioningEnabled: boolean;
  mappings: {
    externalUserId: string;
    email?: string;
    displayName?: string;
  };
}

export function enterpriseManagementAccess(capability: EnterpriseCapability): {
  readonly visible: boolean;
  readonly writable: boolean;
  readonly licenseImportable: true;
} {
  const visible = capability.edition === 'COMMUNITY' || capability.role !== null;
  return {
    visible,
    writable: visible && capability.managementWritable,
    licenseImportable: true
  };
}

export function newOAuthProviderDraft(providerKey: string, origin: string): OAuthProviderDraft {
  return {
    providerKey,
    callbackUri: `${origin}/api/oauth/${encodeURIComponent(providerKey)}/callback`,
    name: '',
    clientId: '',
    clientSecret: '',
    authorizationEndpoint: '',
    tokenEndpoint: '',
    userinfoEndpoint: '',
    scopes: ['openid'],
    pkceMode: 'REQUIRED' as const,
    tokenAuthMethod: 'client_secret_basic' as const,
    autoProvisioningEnabled: false,
    mappings: {
      externalUserId: '/id'
    }
  };
}

export function oauthProviderInput(draft: OAuthProviderDraft): object {
  const clientSecret = draft.clientSecret.trim();
  const email = draft.mappings.email?.trim();
  return {
    providerKey: draft.providerKey,
    name: draft.name,
    clientId: draft.clientId,
    ...(clientSecret === '' ? {} : { clientSecret }),
    authorizationEndpoint: draft.authorizationEndpoint,
    tokenEndpoint: draft.tokenEndpoint,
    userinfoEndpoint: draft.userinfoEndpoint,
    scopes: draft.scopes.filter(Boolean),
    pkceMode: draft.pkceMode,
    tokenAuthMethod: draft.tokenAuthMethod,
    autoProvisioningEnabled: draft.autoProvisioningEnabled,
    mappings: {
      externalUserId: draft.mappings.externalUserId,
      ...(email === undefined || email === '' ? {} : { email }),
      ...(draft.mappings.displayName?.trim()
        ? { displayName: draft.mappings.displayName.trim() }
        : {})
    }
  };
}
import { translate } from './locale-preference-service.js';
