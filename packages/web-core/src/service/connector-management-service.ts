import {
  connectorConnectionDetailsSchema,
  connectorCreateSchema,
  connectorUploadInfoSchema,
  connectorDeleteSchema,
  connectorInstanceSchema,
  connectorOverrideInputSchema,
  connectorOverrideSchema,
  connectorPatchSchema,
  connectorTemplateSchema,
  type ConnectorCreate,
  type ConnectorInstance,
  type ConnectorOverride,
  type ConnectorOverrideInput,
  type ConnectorPatch,
  type ConnectorTarget,
  type ConnectorTemplate
} from '@myagentroam/protocol';

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

function parseEnvelope<T>(raw: unknown, key: string, parse: (value: unknown) => T): T {
  if (raw === null || typeof raw !== 'object' || !(key in raw))
    throw new Error('CONNECTOR_RESPONSE_INVALID');
  return parse((raw as Record<string, unknown>)[key]);
}

function targetPath(target: ConnectorTarget): string {
  if (target.workspaceId === undefined)
    return `/api/connectors/nodes/${encodeURIComponent(target.nodeId)}/overrides`;
  return `/api/connectors/nodes/${encodeURIComponent(target.nodeId)}/workspaces/${encodeURIComponent(target.workspaceId)}/overrides`;
}

export function createConnectorManagementService(request: Request) {
  return {
    async catalog(): Promise<readonly ConnectorTemplate[]> {
      const raw = await request<unknown>('/api/connectors/catalog');
      return parseEnvelope(raw, 'catalog', (items) => connectorTemplateSchema.array().parse(items));
    },
    async instances(): Promise<readonly ConnectorInstance[]> {
      const raw = await request<unknown>('/api/connectors/instances');
      return parseEnvelope(raw, 'instances', (items) =>
        connectorInstanceSchema.array().parse(items)
      );
    },
    async connectionDetails(id: string) {
      const raw = await request<unknown>(
        `/api/connectors/instances/${encodeURIComponent(id)}/connection`,
        { cache: 'no-store' }
      );
      const result = connectorConnectionDetailsSchema.safeParse(raw);
      if (!result.success) throw new Error('CONNECTOR_RESPONSE_INVALID');
      return result.data;
    },
    async create(input: ConnectorCreate): Promise<ConnectorInstance> {
      const body = connectorCreateSchema.parse(input);
      const raw = await request<unknown>('/api/connectors/instances', {
        method: 'POST',
        body: JSON.stringify(body)
      });
      return parseEnvelope(raw, 'instance', (value) => connectorInstanceSchema.parse(value));
    },
    async update(id: string, input: ConnectorPatch): Promise<ConnectorInstance> {
      const body = connectorPatchSchema.parse(input);
      const raw = await request<unknown>(`/api/connectors/instances/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body)
      });
      return parseEnvelope(raw, 'instance', (value) => connectorInstanceSchema.parse(value));
    },
    async remove(id: string, expectedRevision: number): Promise<void> {
      const body = connectorDeleteSchema.parse({ expectedRevision });
      await request(`/api/connectors/instances/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        body: JSON.stringify(body)
      });
    },
    async upload(file: File, target: { instanceId: string } | { organizationId?: number }) {
      const update = 'instanceId' in target;
      const suffix = update
        ? `/${encodeURIComponent(target.instanceId)}`
        : target.organizationId === undefined
          ? ''
          : `?organizationId=${target.organizationId}`;
      const raw = await request<unknown>(`/api/connectors/uploads${suffix}`, {
        method: update ? 'PUT' : 'POST',
        headers: { 'content-type': 'application/zip' },
        body: file
      });
      return parseEnvelope(raw, 'upload', (value) => connectorUploadInfoSchema.parse(value));
    },
    async overrides(
      target: ConnectorTarget,
      signal?: AbortSignal
    ): Promise<readonly ConnectorOverride[]> {
      const raw = await request<unknown>(targetPath(target), {
        ...(signal === undefined ? {} : { signal })
      });
      return parseEnvelope(raw, 'overrides', (items) =>
        connectorOverrideSchema.array().parse(items)
      );
    },
    async setOverride(
      target: ConnectorTarget,
      instanceId: string,
      input: ConnectorOverrideInput
    ): Promise<ConnectorOverride> {
      const body = connectorOverrideInputSchema.parse(input);
      const raw = await request<unknown>(
        `${targetPath(target)}/${encodeURIComponent(instanceId)}`,
        { method: 'PUT', body: JSON.stringify(body) }
      );
      return parseEnvelope(raw, 'override', (value) => connectorOverrideSchema.parse(value));
    }
  };
}
