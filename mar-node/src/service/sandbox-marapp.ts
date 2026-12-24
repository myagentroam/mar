import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appReference, miniAppHelp } from './mini-app-help.js';
import { createServer } from 'node:http';
import { AgentError } from '@myagentroam/agent';
import {
  miniAppArtifactSchema,
  miniAppCommandSchema,
  miniAppLimits,
  type MiniAppArtifactReference,
  type MiniAppCommand
} from '@myagentroam/protocol';
import type { MiniAppResult } from '../hosting/runtime-contracts.js';
import { mountCommand } from './sandbox-command-server.js';

/** The Run owns both the private preview references and the trusted artifact sink.
 * Only validated command metadata and raw ZIPs cross the sandbox boundary. */
export async function acquireSandboxMarapp(
  root: Parameters<typeof mountCommand>[0],
  invoke: (command: MiniAppCommand, signal: AbortSignal, zip?: Buffer) => Promise<MiniAppResult>
) {
  const previews = new Map<string, { url: string; expiresAt: number }>();
  let publish: ((artifact: MiniAppArtifactReference) => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const header = req.headers['x-mar-command'];
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (header ? miniAppLimits.compressed : 1024 * 1024))
          throw new AgentError('APP_PAYLOAD_LIMIT', 'Command exceeds the input limit.');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const raw = JSON.parse(
        typeof header === 'string' ? decodeURIComponent(header) : bytes.toString()
      );
      if (req.url === '/preview') {
        const ticket = previews.get(raw.previewId);
        previews.delete(raw.previewId);
        if (!ticket || ticket.expiresAt <= Date.now())
          throw new AgentError('APP_PREVIEW_INVALID', 'Request a fresh preview.');
        res.end(ticket.url);
        return;
      }
      const command = miniAppCommandSchema.parse(raw);
      if ((command.action === 'upload') !== !!header) throw Error();
      const { metadata, zip } = await invoke(
        command,
        controller.signal,
        header ? bytes : undefined
      );
      if (command.action === 'preview') {
        for (const [id, item] of previews) if (item.expiresAt <= Date.now()) previews.delete(id);
        const previewId = randomUUID();
        const { url, expiresAt, surface, snapshotId } = metadata;
        if (typeof url !== 'string' || typeof expiresAt !== 'number') throw Error();
        previews.set(previewId, { url, expiresAt });
        res.end(JSON.stringify({ previewId, snapshotId, surface, expiresAt }));
        return;
      }
      if (command.action === 'upload' || command.action === 'publish') {
        // A malformed or mismatched receipt cannot establish which write succeeded.
        const artifact = miniAppArtifactSchema.safeParse(metadata).data;
        if (
          !artifact ||
          ('appId' in command && artifact.appId !== command.appId) ||
          (command.action === 'publish' && artifact.snapshotId !== command.snapshotId)
        ) {
          throw new AgentError(
            'APP_OUTCOME_UNKNOWN',
            'Check the current draft and publication before continuing.'
          );
        }
        try {
          if (!publish) throw Error();
          await publish(artifact);
        } catch {
          throw new AgentError(
            'APP_ARTIFACT_FAILED',
            'Saved but the Chat card could not be recorded. Check the app before retrying.',
            { details: artifact }
          );
        }
      }
      if (zip) {
        res.setHeader('content-type', 'application/zip');
        res.setHeader('x-mar-result', encodeURIComponent(JSON.stringify(metadata)));
        res.end(zip);
        return;
      }
      res.end(JSON.stringify(metadata));
    } catch (error) {
      if (!res.destroyed)
        res.writeHead(400).end(
          JSON.stringify(
            error instanceof AgentError
              ? { error: error.code, message: error.publicMessage, details: error.details }
              : {
                  error: 'APP_REQUEST_INVALID',
                  message: 'Invalid MAR Mini App request. See marapp --help.'
                }
          )
        );
    }
  });
  const mount = await mountCommand(
    root,
    'marapp',
    '/mar-app',
    server,
    async (directory, source) => {
      const references = join(directory, 'references');
      await mkdir(references);
      await writeFile(join(references, 'app.md'), await appReference());
      for (const file of ['ui', 'extension', 'theme', 'workbench', 'api'])
        await copyFile(
          new URL(`mini-apps/${file}.md`, miniAppHelp),
          join(references, file + '.md')
        );
      await copyFile(new URL('../../marapp/marapp', import.meta.url), source);
      await copyFile(
        new URL('../../marapp/preview.cjs', import.meta.url),
        join(directory, 'preview.cjs')
      );
    }
  );
  return {
    ...mount,
    bind(sink: NonNullable<typeof publish>) {
      publish = sink;
    },
    async close() {
      previews.clear();
      publish = undefined;
      await mount.close();
    }
  };
}
