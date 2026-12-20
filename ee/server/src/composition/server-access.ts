import { NetworkProxyService } from '@myagentroam/server-core/network-proxy-service';
import { NetworkProxyAccess } from '../rbac/network-proxy-access.js';
import {
  createEnterpriseServerProduct,
  createQuickStartServerProduct
} from './enterprise-product.js';
import { ResourceAccessService } from '../rbac/resource-access-service.js';
import { ResourceMutationService } from '../rbac/resource-mutation-service.js';
import { ResourceManagementDirectory } from '../rbac/resource-management-directory.js';
import {
  CodexCredentialService,
  type CodexCredentialServiceOptions
} from '../service/codex-credential-service.js';
import type { MysqlServerDatabase } from '../mysql/server-database.js';

/** Assemble authentication product policy and resource access against one store. */
export function composeServerAccess(input: {
  readonly database: MysqlServerDatabase;
  readonly now: () => number;
  readonly projectVersion: string;
  readonly chatgptNodeRequest: NonNullable<CodexCredentialServiceOptions['chatgptNodeRequest']>;
  readonly publicKey?: string;
  readonly productUuid?: string | null;
  readonly quickStart?: true;
}) {
  const { database, now } = input;
  const product = input.quickStart
    ? createQuickStartServerProduct({
        database,
        now,
        ...(input.publicKey === undefined ? {} : { publicKey: input.publicKey })
      })
    : createEnterpriseServerProduct({
        database,
        now,
        ...(input.publicKey === undefined ? {} : { publicKey: input.publicKey }),
        ...(input.productUuid === undefined ? {} : { productUuid: input.productUuid })
      });
  const { licenses, authorization } = product;
  const personalHostingAdmission = async (userId: number): Promise<boolean> =>
    userId === 1 &&
    (await licenses.capability(userId)).edition === 'COMMUNITY' &&
    (await authorization.isPersonalAdmin(userId)) === true;
  const localNodeBootstrapAdmission = async (userId: number): Promise<boolean> => {
    if (userId !== 1) return false;
    if (!(await licenses.status()).managementWritable) throw new Error('LICENSE_MANAGEMENT_FROZEN');
    return (await authorization.authorize(userId, 'NODE_MANAGE', { ownerType: 'SYSTEM' })).allowed;
  };
  const networkProxies = new NetworkProxyService(
    database,
    new NetworkProxyAccess(database, authorization),
    now
  );
  const codexCredentials = new CodexCredentialService(database, {
    authorization,
    networkProxies,
    chatgptNodeRequest: input.chatgptNodeRequest,
    now,
    projectVersion: input.projectVersion
  });
  const resources = new ResourceAccessService(
    database,
    authorization,
    now,
    codexCredentials,
    personalHostingAdmission
  );
  const directory = new ResourceManagementDirectory(database, authorization);
  const mutations = new ResourceMutationService(database, authorization, resources, now);
  return {
    product,
    licenses,
    authorization,
    networkProxies,
    codexCredentials,
    resources,
    directory,
    mutations,
    localNodeBootstrapAdmission,
    personalHostingAdmission
  };
}
