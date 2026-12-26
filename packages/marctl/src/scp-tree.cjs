// Walk one source per attachment. Directory records carry a single leaf, never a
// relative path. Only the receiver decides where each leaf can be published.
const { lstat, mkdir, opendir, realpath, chmod, utimes } = require('node:fs/promises');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { homedir } = require('node:os');

// POSIX names are bytes, but the transfer protocol carries UTF-8 strings.
// Lossy decoding can open a different file with the same replacement character.
async function* sourceEntries(directory, pattern, directoriesOnly = false) {
  const encoding = process.platform === 'win32' ? 'utf8' : 'buffer';
  for await (const entry of await opendir(directory, { encoding })) {
    if (directoriesOnly && !entry.isDirectory()) continue;
    const name = entry.name.toString();
    if (pattern !== undefined && !path.matchesGlob(name, pattern)) continue;
    if (Buffer.isBuffer(entry.name) && !isUtf8(entry.name))
      throw new Error('SCP_SOURCE_FILENAME_INVALID');
    yield name;
  }
}

async function sendTree(
  copy,
  { send, readExact, source, inspectTarget, appendFilename, resolvePath }
) {
  async function record(entry) {
    const body = Buffer.from(JSON.stringify(entry));
    const header = Buffer.alloc(2);
    header.writeUInt16BE(body.length);
    await send(Buffer.concat([header, body]));
    if ((await readExact(1))[0] !== 1) throw new Error('SCP_ACK_INVALID');
  }
  async function walk(file, depth, stat) {
    const name = path.basename(file);
    stat ??= await lstat(file);
    if (stat.isFile()) {
      await record({ type: 'file', name });
      await source(file);
      return;
    }
    if (!copy.recursive || !stat.isDirectory() || depth >= 256)
      throw new Error('SCP_SOURCE_INVALID');
    if (!depth && copy.sameNodeTarget) {
      // The local sender can run in a Workspace, not the Node home. Only a
      // remote destination can be relative; local operands are already absolute.
      const target = resolvePath(copy.sameNodeTarget, homedir());
      const { previous } = await inspectTarget(target);
      const resolved = previous
        ? await realpath(target)
        : path.join(await realpath(path.dirname(target)), path.basename(target));
      const relative = path.relative(
        await realpath(file),
        previous?.isDirectory() ? path.join(resolved, name) : resolved
      );
      if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
        throw new Error('SCP_RECURSIVE_TARGET');
    }
    await record({
      type: 'directory',
      name,
      mode: stat.mode & 0o777,
      atime: stat.atimeMs,
      mtime: stat.mtimeMs
    });
    for await (const child of sourceEntries(file))
      await walk(appendFilename(file, child), depth + 1);
    await record({ type: 'up' });
  }
  const { inspected, previous, directoryIntent } = await inspectTarget(copy.path);
  if (copy.pattern) {
    const dir = path.dirname(inspected),
      pattern = path.basename(inspected);
    let matched = false;
    for await (const name of sourceEntries(dir, pattern, directoryIntent)) {
      matched = true;
      await walk(appendFilename(dir, name), 0);
    }
    if (!matched) throw new Error('SCP_NO_MATCH');
  } else {
    if (directoryIntent && previous?.isFile()) throw new Error('SCP_SOURCE_INVALID');
    await walk(inspected, 0, previous);
  }
  await record({ type: 'end' });
}

async function receiveTree(
  copy,
  {
    readExact,
    send,
    destination,
    inspectTarget,
    validateLeaf,
    appendFilename,
    optionalDestinationMetadata
  }
) {
  const { previous, inspected, directoryIntent } = await inspectTarget(copy.path);
  const intoDirectory = previous?.isDirectory() === true;
  if ((copy.directory && !intoDirectory) || previous?.isSymbolicLink())
    throw new Error('SCP_TARGET_INVALID');
  // Do not let a source replace the root or send unrequested siblings.
  const stack = [];
  let started = false;
  const ack = () => send(Buffer.of(1));
  for (;;) {
    const size = (await readExact(2)).readUInt16BE();
    const entry = JSON.parse((await readExact(size)).toString());
    if (entry.type === 'end') {
      if (stack.length || !started) throw new Error('SCP_STREAM_INVALID');
      await ack();
      return;
    }
    if (entry.type === 'up') {
      const dir = stack.pop();
      if (!dir) throw new Error('SCP_STREAM_INVALID');
      if (copy.preserve) await utimes(dir.path, new Date(dir.atime), new Date(dir.mtime));
      if (copy.preserve || dir.created)
        await chmod(dir.path, copy.preserve ? dir.mode : dir.mode & ~process.umask());
      await ack();
      continue;
    }
    validateLeaf(entry.name);
    if (!stack.length && started && !copy.directory) throw new Error('SCP_STREAM_INVALID');
    started = true;
    const parent = stack.at(-1)?.path ?? (intoDirectory ? inspected : undefined);
    const file = parent ? appendFilename(parent, entry.name) : inspected;
    if (entry.type === 'directory') {
      if (
        stack.length >= 256 ||
        !Number.isInteger(entry.mode) ||
        entry.mode < 0 ||
        entry.mode > 0o777 ||
        !Number.isFinite(entry.atime) ||
        !Number.isFinite(entry.mtime)
      )
        throw new Error('SCP_METADATA_INVALID');
      const present = await optionalDestinationMetadata(file);
      if (!present) await mkdir(file, { mode: 0o700 });
      else if (!present.isDirectory()) throw new Error('SCP_TARGET_INVALID');
      stack.push({ ...entry, path: file, created: !present });
      await ack();
    } else if (entry.type === 'file') {
      if (!parent && directoryIntent) throw new Error('SCP_TARGET_INVALID');
      await ack();
      const header = await readExact(28);
      await destination({
        path: file,
        size: Number(header.readBigUInt64BE()),
        sourceMode: header.readUInt32BE(8),
        atimeMs: header.readDoubleBE(12),
        mtimeMs: header.readDoubleBE(20),
        preserve: copy.preserve
      });
    } else throw new Error('SCP_STREAM_INVALID');
  }
}

exports.transferTree = (copy, io) =>
  copy.mode === 'send' ? sendTree(copy, io) : receiveTree(copy, io);
