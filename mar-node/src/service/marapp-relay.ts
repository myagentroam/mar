import { AgentError } from '@myagentroam/agent';
import { marappEndpoint, type MarappRequest } from '@myagentroam/protocol';
import { z } from 'zod';
import type { NodeConfig } from '../config.js';
import type { MiniAppResult } from '../hosting/runtime-contracts.js';

const failure = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    parameters: z.unknown().optional()
  })
});
const conflicts = {
  REVISION_CONFLICT: z.object({ currentRevision: z.coerce.number().int().safe().nonnegative() }),
  APP_CONFLICT: z.object({
    draftSnapshotId: z.string().uuid(),
    // Public HTTP error parameters omit empty strings for unpublished apps.
    publishedSnapshotId: z
      .string()
      .uuid()
      .optional()
      .transform((value) => value ?? null)
  })
};
/** Use the connected Node's origin, not the public browser origin. Never retry ambiguous writes. */
export async function invokeMarapp(
  config: NodeConfig | undefined,
  origin: string | undefined,
  input: MarappRequest,
  signal: AbortSignal,
  zip?: Buffer
): Promise<MiniAppResult> {
  if (!config?.nodeId || !config.credential || !origin)
    throw new AgentError('APP_SERVER_UNAVAILABLE', 'The MAR Mini App server is unavailable.');
  try {
    const metadata = JSON.stringify(input);
    const response = await fetch(origin + marappEndpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: {
        'x-mar-node-id': config.nodeId,
        authorization: `Bearer ${config.credential}`,
        ...(zip
          ? { 'content-type': 'application/zip', 'x-mar-command': encodeURIComponent(metadata) }
          : { 'content-type': 'application/json' })
      },
      body: zip ? new Uint8Array(zip) : metadata
    });
    if (!response.ok) {
      const { error } = failure.parse(await response.json());
      const recovery =
        error.code === 'REVISION_CONFLICT' || error.code === 'APP_CONFLICT'
          ? conflicts[error.code].safeParse(error.parameters).data
          : undefined;
      throw new AgentError(error.code, error.message, {
        details: { requestId: error.requestId, ...recovery }
      });
    }
    const c = input.command;
    if (c.action === 'download') {
      if (response.headers.get('content-type') !== 'application/zip') throw Error();
      return {
        metadata: JSON.parse(decodeURIComponent(response.headers.get('x-mar-result') ?? '')),
        zip: Buffer.from(await response.arrayBuffer())
      };
    }
    const data = z.record(z.string(), z.unknown()).parse(await response.json());
    if (c.action === 'preview') {
      const path = data['url'];
      if (
        typeof path !== 'string' ||
        !path.startsWith(`/apps/${c.appId}/snapshots/${c.snapshotId}/#preview=`)
      )
        throw Error();
      data['url'] = origin + path;
    }
    return { metadata: data };
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError('APP_OUTCOME_UNKNOWN', 'Check current state before retrying.');
  }
}
