import { matchesScpName } from './scp-endpoint.mjs';
import { MarctlError } from './errors.mjs';
import { CHUNK, WINDOW } from './scp-protocol.mjs';

export async function copyBytes(source, destination) {
  const sizeBytes = await source.read(8);
  const size = sizeBytes.readBigUInt64BE();
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new MarctlError('Copy source is too large.');
  const metadata = await source.read(20);
  await destination.open(Number(size), metadata, async (target) => {
    await relayFile(source, target, Number(size));
    await target.done();
  });
  await source.done();
}

async function relayFile(source, target, size) {
  if ((await target.read(1))[0] !== 1)
    throw new MarctlError('Copy target did not accept the file.');
  let remaining = Number(size);
  let acknowledged = Promise.resolve();
  const pending = [];
  for (;;) {
    const header = await source.read(4);
    const length = header.readUInt32BE();
    if (length > CHUNK || length > remaining)
      throw new MarctlError('Copy source sent an invalid chunk.');
    await target.send(header);
    if (length === 0) {
      await acknowledged;
      await target.send(await source.read(32));
      if (remaining !== 0 || (await target.read(1))[0] !== 2)
        throw new MarctlError('Copy target did not verify the file.');
      break;
    }
    await target.send(await source.read(length));
    // Keep one ordered ACK reader while sending up to a bounded window ahead.
    acknowledged = acknowledged.then(async () => {
      if ((await target.read(1))[0] !== 1) throw new MarctlError('Copy target rejected the chunk.');
      await source.send(Buffer.from([1]));
    });
    acknowledged.catch((error) => {
      // ACK failures use the same copy-wide cancellation as transport failures.
      source.fail(error);
    });
    pending.push(acknowledged);
    remaining -= length;
    if (pending.length >= WINDOW) await pending.shift();
  }
}

// Both workers acknowledge each structural transition. File bytes retain the
// original bounded window and checksum; there is no manifest buffered in memory.
export async function copyTree(source, target, expected, request) {
  let depth = 0;
  for (;;) {
    const header = await source.read(2);
    const length = header.readUInt16BE();
    if (!length || length + 2 > CHUNK) throw new MarctlError('Invalid copy record length.');
    const body = await source.read(length);
    const entry = JSON.parse(body.toString());
    // Only the CLI knows the requested scope. Do not let a peer expand a file
    // pattern into directory writes merely because both use the tree stream.
    if (!depth && entry.type === 'file' && request.directoryOnly)
      throw new MarctlError('Unexpected copy file.');
    if (entry.type === 'directory' && !request.recursive)
      throw new MarctlError('Unexpected copy directory.');
    if (
      !depth &&
      (entry.type === 'directory' || entry.type === 'file') &&
      expected !== undefined &&
      !matchesScpName(entry.name, expected, request)
    )
      throw new MarctlError('Unexpected copy source name.');
    if (entry.type === 'directory') depth++;
    if (entry.type === 'up') depth--;
    await target.send(Buffer.concat([header, body]));
    const ack = await target.read(1);
    if (ack[0] !== 1) throw new MarctlError('Invalid copy record acknowledgement.');
    await source.send(ack);
    if (entry.type === 'end') break;
    if (entry.type === 'file') {
      const metadata = await source.read(28);
      await target.send(metadata);
      await relayFile(source, target, Number(metadata.readBigUInt64BE()));
    }
  }
  await target.done();
  await source.done();
}
