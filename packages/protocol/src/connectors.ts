import { wireInteger } from './wire-values.js';
/** Connector wire boundaries: public templates, management writes, trusted artifacts and run grants. */
import { z } from 'zod';
import { resourceOwnershipSchema } from './enterprise.js';
import { modelSocks5UrlSchema, networkProxyReferenceSchema } from './network-proxy.js';
import {
  connectorSceneSchema,
  runtimeCredentialTicketSchema
} from './runtime-credential-ticket.js';

const id = z.string().trim().min(1).max(128);
const revision = z.number().int().positive().safe();
const packageId = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9-]*$/u);
const version = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/u);
const name = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/u);
const scenes = z.array(connectorSceneSchema).min(1).max(3);
const value = z.union([z.string().max(16384), z.boolean()]);
const parameters = z.record(name, value);
const edits = z.record(name, value.nullable());
const credentialType = z.enum(['API_KEY', 'SOCKS5_URL', 'CODEX_OAUTH']);
export type ConnectorCredentialType = z.infer<typeof credentialType>;
export const connectorFieldSchema = z
  .object({
    type: z.enum(['string', 'boolean']),
    enum: z.array(z.string()).optional(),
    const: z.string().optional(),
    default: value.optional(),
    format: z.enum(['socks5-url', 'codex-credential']).optional(),
    writeOnly: z.boolean().optional(),
    minLength: wireInteger.nonnegative().optional(),
    maxLength: revision.optional(),
    'x-labelKey': id
  })
  .strict();
export type ConnectorField = z.infer<typeof connectorFieldSchema>;
export const connectorBranchSchema = z
  .object({ properties: z.record(name, connectorFieldSchema), required: z.array(name) })
  .strict();
export type ConnectorBranch = z.infer<typeof connectorBranchSchema>;
export const connectorConfigSchema = connectorBranchSchema.partial().extend({
  type: z.literal('object'),
  additionalProperties: z.literal(false),
  oneOf: z.array(connectorBranchSchema).min(1).optional()
});
export type ConnectorConfigSchema = z.infer<typeof connectorConfigSchema>;
export const connectorUploadLimits = { bytes: 10 * 1024 * 1024, files: 1024, path: 512 } as const;
const description = z.string().trim().min(1).max(1024).optional();
const skillName = z
  .string()
  .max(128)
  .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u);
const template = {
  description,
  id: packageId,
  name: id,
  version,
  configVersion: revision,
  // Older packages declared a mode list. It is metadata, not an execution grant.
  scenes: scenes.default(() => [...connectorSceneSchema.options]),
  configSchema: connectorConfigSchema.optional()
};
export const connectorTemplateSchema = z.object({
  ...template,
  custom: z.object({ sourceId: packageId, instanceId: id }).optional(),
  capabilities: z.array(z.enum(['SKILL', 'TOOL', 'SCRIPT']))
});
export type ConnectorTemplate = z.infer<typeof connectorTemplateSchema>;
export const connectorManifestSchema = z
  .object({
    ...template,
    manifestVersion: z.literal(1),
    sourceId: packageId.optional(),
    runtimeApiVersion: revision,
    entry: id.optional(),
    setup: z.boolean().optional(),
    skills: z
      .array(z.object({ name: skillName, requiredTools: z.array(name).default([]) }).strict())
      .optional(),
    scripts: z
      .array(
        z
          .object({
            // Binding identifier for the local credential API, not a command name.
            name,
            // Legacy v1 archives retain this label. It has no execution semantics.
            description,
            file: z.string().min(1).max(connectorUploadLimits.path),
            credentials: z.array(name).default([])
          })
          .strict()
      )
      .optional(),
    tools: z
      .array(z.union([name, z.object({ name, exposure: z.enum(['direct', 'deferred']) }).strict()]))
      .optional(),
    credentials: z.record(name, z.object({ type: credentialType, field: name }).strict()).optional()
  })
  .strict();
export type ConnectorManifest = z.infer<typeof connectorManifestSchema>;
/** Package producers index standard skill directories. Manifest entries only add tool requirements. */
export function indexConnectorSkills(
  manifest: ConnectorManifest,
  paths: Iterable<string>
): ConnectorManifest {
  const skills = new Map((manifest.skills ?? []).map((skill) => [skill.name, skill]));
  if (skills.size !== (manifest.skills?.length ?? 0)) throw new Error('CONNECTOR_MANIFEST_INVALID');
  let setup = false;
  const found = new Set<string>();
  for (const path of paths) {
    if (path === 'SKILL.md') setup = true;
    const match = /^skills\/([^/]+)\/SKILL\.md$/u.exec(path);
    if (!match) continue;
    const key = skillName.parse(match[1]);
    found.add(key);
    if (!skills.has(key)) skills.set(key, { name: key, requiredTools: [] });
  }
  if (found.size !== skills.size || (manifest.setup && !setup))
    throw new Error('CONNECTOR_MANIFEST_FILE_MISSING');
  return {
    ...manifest,
    ...(setup ? { setup: true } : {}),
    ...(skills.size ? { skills: [...skills.values()] } : {})
  };
}
export const connectorPackageSchema = z.object({
  id: packageId,
  version,
  contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
  size: revision.max(64 * 1024 * 1024),
  configVersion: revision,
  runtimeApiVersion: revision
});
export type ConnectorPackage = z.infer<typeof connectorPackageSchema>;
const packages = z
  .array(connectorPackageSchema)
  .refine(
    (items) => new Set(items.map((i) => i.id)).size === items.length,
    'Duplicate connector package'
  );
// Batches are transport framing only. Capabilities and catalogs describe the complete Node.
export const connectorCatalogBatchSize = 64;
export const connectorCatalogBatchSchema = z.object({
  packages: z.array(connectorPackageSchema).max(connectorCatalogBatchSize),
  done: z.boolean()
});
export const connectorPackagesResponseSchema = z.object({ packages });
export type ConnectorPackagesResponse = z.infer<typeof connectorPackagesResponseSchema>;
export const connectorCapabilitySchema = z.object({
  apiVersion: revision,
  packages,
  failures: z.array(z.object({ id: packageId, code: id })).optional()
});
export type ConnectorCapability = z.infer<typeof connectorCapabilitySchema>;
export const connectorArchiveSchema = z
  .object({
    files: z
      .array(
        z
          .object({ path: z.string().min(1).max(connectorUploadLimits.path), content: z.string() })
          .strict()
      )
      .min(1)
      .max(connectorUploadLimits.files)
  })
  .strict();
export type ConnectorArchive = z.infer<typeof connectorArchiveSchema>;

const switches = { enabled: z.boolean(), defaultEnabled: z.boolean() };
const identity = { packageId, configVersion: revision, ownership: resourceOwnershipSchema };
export const connectorInstanceSchema = z.object({
  id,
  ...identity,
  revision,
  ...switches,
  config: parameters,
  pendingConfiguration: z.boolean().optional(),
  unavailable: z.boolean().optional(),
  configured: z.record(name, z.boolean())
});
export type ConnectorInstance = z.infer<typeof connectorInstanceSchema>;
/** Sensitive, editor-only projection. Never merge it into an instance summary. */
export const connectorConnectionDetailsSchema = z
  .object({
    revision,
    proxies: z.record(name, modelSocks5UrlSchema),
    networkProxies: z.record(name, networkProxyReferenceSchema).optional()
  })
  .strict();
export type ConnectorConnectionDetails = z.infer<typeof connectorConnectionDetailsSchema>;
export const connectorCreateSchema = z
  .object({
    ...identity,
    ownership: resourceOwnershipSchema.optional(),
    ...switches,
    config: edits,
    networkProxyIds: z.record(name, id.nullable()).optional()
  })
  .strict();
export type ConnectorCreate = z.infer<typeof connectorCreateSchema>;
export const connectorPatchSchema = z
  .object(switches)
  .partial()
  .extend({
    expectedRevision: revision,
    expectedVersion: version.optional(),
    configVersion: revision,
    config: edits.optional(),
    networkProxyIds: z.record(name, id.nullable()).optional()
  })
  .strict();
export type ConnectorPatch = z.infer<typeof connectorPatchSchema>;
export const connectorDeleteSchema = z.object({ expectedRevision: revision }).strict();
export const connectorTargetSchema = z.object({ nodeId: id, workspaceId: id.optional() }).strict();
export type ConnectorTarget = z.infer<typeof connectorTargetSchema>;
const mode = z.enum(['INHERIT', 'ON', 'OFF']);
export const connectorOverrideInputSchema = z
  .object({ mode, expectedRevision: id.nullable(), expectedVersion: version.optional() })
  .strict();
export type ConnectorOverrideInput = z.infer<typeof connectorOverrideInputSchema>;
export const connectorOverrideSchema = z.object({
  instanceId: id,
  packageId,
  ownership: resourceOwnershipSchema,
  enabled: z.boolean(),
  mode,
  effectiveEnabled: z.boolean(),
  shadowed: z.literal(true).optional(),
  source: z.enum(['DEFAULT', 'NODE', 'WORKSPACE']),
  revision: id.nullable(),
  syncStatus: z.enum(['READY', 'PENDING', 'FAILED', 'INCOMPATIBLE', 'OFFLINE', 'NOT_DISTRIBUTED']),
  custom: z.boolean().optional(),
  name: id.optional(),
  sourceId: packageId.optional(),
  targetVersion: version,
  installedVersion: version.optional()
});
export type ConnectorOverride = z.infer<typeof connectorOverrideSchema>;

const ticket = z.string().min(1).max(16384);
const staticType = z.enum(['API_KEY', 'SOCKS5_URL']);
export const connectorCredentialBindingSchema = z.union([
  z.object({ type: staticType, ticket }),
  z.object({
    type: z.literal('CODEX_OAUTH'),
    ticket: runtimeCredentialTicketSchema.refine(
      (t) => t.purpose === 'IMAGE_GENERATION' && t.connector !== undefined,
      'Connector ticket required'
    )
  })
]);
export type ConnectorCredentialBinding = z.infer<typeof connectorCredentialBindingSchema>;
export const preparedConnectorSchema = z.object({
  sourceId: packageId.optional(),
  packageId,
  version,
  configVersion: revision,
  instanceId: id,
  bindingRevision: revision,
  config: parameters,
  // Only the Server determines where this particular prepared binding can be consumed.
  scenes,
  credentialBindings: z.record(name, connectorCredentialBindingSchema).optional()
});
export type PreparedConnector = z.infer<typeof preparedConnectorSchema>;
export const preparedConnectorLimits = { count: 64, bytes: 256 * 1024 } as const;
export const preparedConnectorsSchema = z
  .array(preparedConnectorSchema)
  .max(preparedConnectorLimits.count)
  .refine(
    (items) => new Set(items.map((i) => i.packageId)).size === items.length,
    'Duplicate prepared connector'
  )
  .refine(
    (items) =>
      new TextEncoder().encode(JSON.stringify(items)).byteLength <= preparedConnectorLimits.bytes,
    'Connector payload too large'
  );
export const connectorCredentialRequestSchema = z
  .object({ name, ticket, runtimeScopeId: id, executionId: id })
  .strict();
export type ConnectorCredentialRequest = z.infer<typeof connectorCredentialRequestSchema>;
export const connectorCredentialResponseSchema = z
  .object({ type: staticType, value: z.string().min(1).max(16384) })
  .strict();
export type ConnectorCredentialResponse = z.infer<typeof connectorCredentialResponseSchema>;

export const connectorUploadInfoSchema = z.object({
  instanceId: id,
  packageId,
  sourceId: packageId,
  version,
  name: id,
  ownership: resourceOwnershipSchema,
  enabled: z.boolean(),
  pendingConfiguration: z.boolean()
});
export type ConnectorUploadInfo = z.infer<typeof connectorUploadInfoSchema>;
