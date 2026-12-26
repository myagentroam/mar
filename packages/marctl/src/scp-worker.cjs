const { createHash, randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { link, lstat, open, rename, unlink } = require('node:fs/promises');
const path = require('node:path');

const CHUNK = 32 * 1024;
const WINDOW = 8;
const MAX_BUFFERED_BYTES = WINDOW * (CHUNK + 4) + 64;
const input = process.stdin[Symbol.asyncIterator]();
let pending = Buffer.alloc(0);

async function readExact(length) {
  while (pending.length < length) {
    const next = await input.next();
    if (next.done) throw new Error('SCP_STREAM_TRUNCATED');
    pending = Buffer.concat([pending, next.value]);
    if (pending.length > MAX_BUFFERED_BYTES) throw new Error('SCP_INPUT_OVERFLOW');
  }
  const data = pending.subarray(0, length);
  pending = pending.subarray(length);
  return data;
}

async function send(data) {
  await new Promise((resolve, reject) => {
    process.stdout.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

function frameLength(size) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(size);
  return buffer;
}

function fileMetadata(stat) {
  const bytes = Buffer.alloc(20);
  bytes.writeUInt32BE(stat.mode & 0o777, 0);
  bytes.writeDoubleBE(stat.atimeMs, 4);
  bytes.writeDoubleBE(stat.mtimeMs, 12);
  return bytes;
}

function appendFilename(directory, filename) {
  const separator =
    directory.endsWith(path.sep) || (process.platform === 'win32' && directory.endsWith('/'))
      ? ''
      : path.sep;
  return `${directory}${separator}${filename}`;
}

async function optionalDestinationMetadata(target) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function validateLeaf(sourceBasename) {
  const targetPath = process.platform === 'win32' ? path.win32 : path.posix;
  if (
    typeof sourceBasename !== 'string' ||
    !sourceBasename ||
    sourceBasename === '.' ||
    sourceBasename === '..' ||
    sourceBasename.includes('\0') ||
    targetPath.basename(sourceBasename) !== sourceBasename ||
    (process.platform === 'win32' &&
      // eslint-disable-next-line no-control-regex -- Reject control characters explicitly at the input boundary.
      (/[<>:"/\\|?*\x00-\x1f]/u.test(sourceBasename) ||
        /[. ]$/u.test(sourceBasename) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(sourceBasename)))
  )
    throw new Error('SCP_SOURCE_FILENAME_INVALID');
}

async function inspectTarget(target) {
  const targetPath = process.platform === 'win32' ? path.win32 : path.posix;
  const directoryIntent = (
    process.platform === 'win32' ? /(?:^|[\\/])\.{0,2}$/u : /(?:^|\/)\.{0,2}$/u
  ).test(target);
  // A trailing slash or dot must not disguise the final directory symlink.
  let inspected = target;
  const trailingDirectorySyntax = process.platform === 'win32' ? /[\\/]+\.?$/u : /\/+\.?$/u;
  for (;;) {
    const trimmed = inspected.replace(trailingDirectorySyntax, '');
    if (trimmed === inspected || trimmed.length < targetPath.parse(inspected).root.length) break;
    inspected = trimmed;
  }
  return { inspected, directoryIntent, previous: await optionalDestinationMetadata(inspected) };
}

async function resolveDestination(target, sourceBasename) {
  const { directoryIntent, previous } = await inspectTarget(target);
  if (previous?.isDirectory() && !previous.isSymbolicLink()) {
    validateLeaf(sourceBasename);
    const finalPath = appendFilename(target, sourceBasename);
    return { path: finalPath, previous: await optionalDestinationMetadata(finalPath) };
  }
  if (directoryIntent) throw new Error('SCP_TARGET_INVALID');
  // Keep the first observation of a direct target for write admission and publication.
  return { path: target, previous };
}

async function source(target) {
  if (process.platform === 'win32' && !(await lstat(target)).isFile())
    throw new Error('SCP_SOURCE_INVALID');
  // POSIX can reject links at open and check the file type on the opened descriptor.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(target, flags);
  try {
    const current = await handle.stat();
    if (!current.isFile() || !Number.isSafeInteger(current.size))
      throw new Error('SCP_SOURCE_INVALID');
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(current.size));
    await send(size);
    await send(fileMetadata(current));
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(CHUNK);
    let offset = 0;
    let acknowledged = Promise.resolve();
    const pendingAcks = [];
    while (offset < current.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(CHUNK, current.size - offset),
        offset
      );
      if (bytesRead === 0) throw new Error('SCP_SOURCE_CHANGED');
      hash.update(buffer.subarray(0, bytesRead));
      await send(Buffer.concat([frameLength(bytesRead), buffer.subarray(0, bytesRead)]));
      // Serialize ACK reads without making each file read wait for a round trip.
      acknowledged = acknowledged.then(async () => {
        if ((await readExact(1))[0] !== 1) throw new Error('SCP_ACK_INVALID');
      });
      acknowledged.catch(() => undefined);
      pendingAcks.push(acknowledged);
      offset += bytesRead;
      if (pendingAcks.length >= WINDOW) await pendingAcks.shift();
    }
    await acknowledged;
    if ((await handle.read(buffer, 0, 1, offset)).bytesRead !== 0)
      throw new Error('SCP_SOURCE_CHANGED');
    await send(Buffer.concat([frameLength(0), hash.digest()]));
  } finally {
    await handle.close();
  }
}

async function destination({
  path: target,
  sourceBasename,
  size,
  sourceMode,
  atimeMs,
  mtimeMs,
  preserve
}) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('SCP_SIZE_INVALID');
  if (
    !Number.isInteger(sourceMode) ||
    sourceMode < 0 ||
    sourceMode > 0o777 ||
    !Number.isFinite(atimeMs) ||
    !Number.isFinite(mtimeMs)
  )
    throw new Error('SCP_METADATA_INVALID');
  const { path: destinationTarget, previous } = await resolveDestination(target, sourceBasename);
  if (previous !== undefined && (!previous.isFile() || previous.isSymbolicLink()))
    throw new Error('SCP_TARGET_INVALID');
  // Do not extend a leaf that may already occupy the filesystem name limit.
  const temporary = appendFilename(path.dirname(destinationTarget), `.marctl-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  let published = false;
  try {
    if (previous !== undefined) {
      const existing = await open(
        destinationTarget,
        constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      ).catch((error) => {
        // Only an absent initial lookup can take the new-file path.
        if (error.code === 'ENOENT') throw new Error('SCP_TARGET_CHANGED');
        throw error;
      });
      try {
        if (!(await existing.stat()).isFile()) throw new Error('SCP_TARGET_INVALID');
      } finally {
        await existing.close();
      }
    }
    await send(Buffer.from([1]));
    const hash = createHash('sha256');
    let received = 0;
    for (;;) {
      const length = (await readExact(4)).readUInt32BE();
      if (length === 0) break;
      if (length > CHUNK || received + length > size) throw new Error('SCP_SIZE_INVALID');
      const bytes = await readExact(length);
      hash.update(bytes);
      let written = 0;
      while (written < bytes.length) {
        const result = await handle.write(
          bytes,
          written,
          bytes.length - written,
          received + written
        );
        written += result.bytesWritten;
      }
      received += length;
      await send(Buffer.from([1]));
    }
    const expectedHash = await readExact(32);
    if (received !== size || !hash.digest().equals(expectedHash))
      throw new Error('SCP_CHECKSUM_MISMATCH');
    if (preserve) await handle.utimes(new Date(atimeMs), new Date(mtimeMs));
    await handle.chmod(
      preserve
        ? sourceMode
        : previous === undefined
          ? sourceMode & ~process.umask()
          : previous.mode & 0o777
    );
    await handle.sync();
    await handle.close();
    if (previous === undefined) {
      await link(temporary, destinationTarget);
    } else {
      const current = await lstat(destinationTarget);
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        previous.mode !== current.mode ||
        previous.size !== current.size ||
        previous.mtimeMs !== current.mtimeMs ||
        previous.ctimeMs !== current.ctimeMs
      )
        throw new Error('SCP_TARGET_CHANGED');
      await rename(temporary, destinationTarget);
    }
    published = true;
    await send(Buffer.from([2]));
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    if (!published) process.exitCode = 1;
  }
}

// Only the endpoint knows the service account home and native path syntax.
function resolvePath(value, home = process.cwd()) {
  if (path.isAbsolute(value)) return value;
  if (value === '~' || value === '.') return home;
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\')))
    value = value.slice(2);
  return appendFilename(home, value);
}

async function main() {
  const copy = JSON.parse(process.argv[2] ?? 'null');
  if (typeof copy?.path !== 'string' || !copy.path) throw new Error('SCP_PATH_INVALID');
  copy.path = resolvePath(copy.path);
  const target = copy.path;
  // Win32 collapses missing/.. before the filesystem lookup. Never redirect
  // reads or writes to a different existing directory through a missing parent.
  if (process.platform === 'win32') {
    for (const match of target.matchAll(/[\\/]\.\.(?=[\\/]|$)/gu)) {
      const parent = await lstat(target.slice(0, match.index + 1));
      if (!parent.isDirectory()) throw new Error('SCP_PATH_INVALID');
    }
  }
  if (!path.isAbsolute(target) || target.includes('\0')) throw new Error('SCP_PATH_INVALID');
  if (copy.mode === 'read') await source(target);
  else if (copy.mode === 'write') await destination(copy);
  else if (copy.mode === 'send' || copy.mode === 'receive') {
    const { transferTree } = require('./scp-tree.cjs');
    await transferTree(copy, {
      source,
      destination,
      readExact,
      send,
      inspectTarget,
      validateLeaf,
      appendFilename,
      resolvePath,
      optionalDestinationMetadata
    });
  } else throw new Error('SCP_MODE_INVALID');
}

void main()
  .catch((error) => {
    const code = error.code ?? error.message;
    process.stderr.write(`${/^(?:SCP_[A-Z_]+|E[A-Z]+)$/u.test(code) ? code : 'SCP_FAILED'}\n`);
    process.exitCode = 1;
  })
  .finally(() => process.stdin.destroy());
