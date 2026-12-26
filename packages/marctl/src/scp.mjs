import { MarctlError } from './errors.mjs';
import { parseScpEndpoint, scpSourceSelection, hasScpPattern } from './scp-endpoint.mjs';
import { copyBytes, copyTree } from './scp-copy.mjs';
import { withWorker } from './scp-workers.mjs';

export async function runScp({
  source,
  additionalSources = [],
  recursive = false,
  localNodeId,
  destination,
  preserve = false,
  client,
  resolveNode,
  translate,
  signal
}) {
  const sources = [source, ...additionalSources].map(parseScpEndpoint);
  const to = parseScpEndpoint(destination);
  if (!to.host && sources.some((item) => !item.host))
    throw new MarctlError('At least one copy endpoint must be a Node.');
  const references = [...new Set([...sources, to].map((item) => item.host).filter(Boolean))];
  const controller = new AbortController();
  let rejectResolution;
  const interrupt = () => {
    controller.abort(new MarctlError('Copy was interrupted.'));
    rejectResolution?.(controller.signal.reason);
  };
  signal?.addEventListener('abort', interrupt, { once: true });
  if (signal?.aborted) interrupt();
  try {
    controller.signal.throwIfAborted();
    const nodes = await new Promise((resolve, reject) => {
      rejectResolution = reject;
      Promise.all(references.map((host) => resolveNode(host))).then(resolve, reject);
    });
    rejectResolution = undefined;
    controller.signal.throwIfAborted();
    const byHost = new Map(references.map((host, index) => [host, nodes[index]]));
    const resolved = ({ host, path }) => {
      if (!host) return { path, platform: process.platform };
      const { id: nodeId, platform } = byHost.get(host);
      return { path, nodeId, platform };
    };
    const context = { client, translate, controller };
    const target = resolved(to);
    for (const endpoint of sources) {
      const from = resolved(endpoint);
      const pattern = Boolean(from.nodeId && hasScpPattern(from.path));
      const tree = recursive || pattern || sources.length > 1;
      const { basename: sourceBasename, directoryOnly } = scpSourceSelection(
        from.path,
        tree,
        from.platform
      );
      if (tree) {
        const send = {
          mode: 'send',
          recursive,
          pattern,
          // A local path can also address the selected Node's filesystem.
          ...((from.nodeId ?? localNodeId) === (target.nodeId ?? localNodeId) && recursive
            ? { sameNodeTarget: target.path }
            : {})
        };
        const receive = { mode: 'receive', preserve, directory: pattern || sources.length > 1 };
        await withWorker(from, send, context, (input) =>
          withWorker(target, receive, context, (output) =>
            copyTree(input, output, sourceBasename, {
              pattern,
              recursive,
              directoryOnly,
              platform: from.platform
            })
          )
        );
      } else {
        await copyFile(from, target, sourceBasename, preserve, context);
      }
      controller.signal.throwIfAborted();
    }
    return 0;
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    rejectResolution = undefined;
    signal?.removeEventListener('abort', interrupt);
  }
}

async function copyFile(from, target, sourceBasename, preserve, context) {
  return withWorker(from, { mode: 'read' }, context, (channel) =>
    copyBytes(channel, {
      open: (size, metadata, use) =>
        withWorker(
          target,
          {
            mode: 'write',
            size,
            sourceMode: metadata.readUInt32BE(0),
            atimeMs: metadata.readDoubleBE(4),
            mtimeMs: metadata.readDoubleBE(12),
            preserve,
            sourceBasename
          },
          context,
          use
        )
    })
  );
}
