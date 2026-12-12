import type { FileHandle } from 'node:fs/promises';
import type { NavigationTagRecord } from './navigation-target-validator.js';

const MAX_TAG_LINE_BYTES = 16 * 1024;
/** Query-local byte window for binary probes and adjacent equal-name rows. Only
 * complete lines are decoded, so a window boundary cannot split a UTF-8 tag. */
export class TagReader {
  private readonly buffer: Buffer;
  private start = 0;
  private end = 0;

  constructor(
    private readonly handle: FileHandle,
    private readonly size: number
  ) {
    this.buffer = Buffer.allocUnsafe(Math.min(size, 2 * (MAX_TAG_LINE_BYTES + 1)));
  }

  async firstOffset(symbol: string): Promise<number> {
    let low = 0;
    let high = this.size;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const line = await this.lineAt(middle);
      if (!line) {
        high = middle;
        continue;
      }
      const tag = parseTag(line.text);
      if (!tag || compareTagNames(tag.name, symbol) < 0) low = line.nextOffset;
      else high = line.start;
    }
    return low;
  }

  private bufferedLine(offset: number) {
    if (offset < this.start || offset >= this.end) return undefined;
    const content = this.buffer.subarray(0, this.end - this.start);
    const index = offset - this.start;
    const start = content.subarray(0, index).lastIndexOf(0x0a) + 1;
    if (start === 0 && this.start !== 0) return undefined;
    const newline = content.indexOf(0x0a, index);
    if (newline < 0 || newline - start > MAX_TAG_LINE_BYTES) return undefined;
    const end = content[newline - 1] === 0x0d ? newline - 1 : newline;
    return {
      start: this.start + start,
      nextOffset: this.start + newline + 1,
      text: content.toString('utf8', start, end)
    };
  }

  async lineAt(offset: number) {
    const hit = this.bufferedLine(offset);
    if (hit || offset >= this.size) return hit;
    this.start = Math.max(
      0,
      Math.min(offset - MAX_TAG_LINE_BYTES - 1, this.size - this.buffer.length)
    );
    this.end = this.start;
    while (this.end - this.start < this.buffer.length) {
      const used = this.end - this.start;
      const { bytesRead } = await this.handle.read(
        this.buffer,
        used,
        this.buffer.length - used,
        this.end
      );
      if (bytesRead === 0) break;
      this.end += bytesRead;
    }
    return this.bufferedLine(offset);
  }
}

export function parseTag(text: string): NavigationTagRecord | undefined {
  if (
    text.length === 0 ||
    text.startsWith('!_TAG_') ||
    Buffer.byteLength(text) > MAX_TAG_LINE_BYTES
  )
    return undefined;
  const fields = text.split('\t');
  if (fields.length < 3) return undefined;
  const [name, path, excmd, ...extensions] = fields;
  if (
    name === undefined ||
    path === undefined ||
    excmd === undefined ||
    name.length === 0 ||
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    return undefined;
  const match = /^([1-9][0-9]*);?"?$/u.exec(excmd);
  if (match === null) return undefined;
  const line = Number(match[1]);
  if (!Number.isSafeInteger(line) || line < 1) return undefined;
  let kind: string | undefined;
  let scope: string | undefined;
  let reference = false;
  for (const extension of extensions) {
    // In u-ctags, --fields=+K emits a bare long kind, e.g. `variable`.
    if (extension !== '' && !extension.includes(':')) kind ??= extension;
    else if (extension.startsWith('kind:')) kind ??= extension.slice('kind:'.length);
    else if (extension.startsWith('extras:'))
      reference = extension.slice('extras:'.length).split(',').includes('reference');
    else if (
      extension.startsWith('scope:') ||
      extension.startsWith('class:') ||
      extension.startsWith('namespace:')
    )
      scope ??= extension.slice(extension.indexOf(':') + 1);
  }
  return { name, path, line, kind, scope, reference };
}

export function compareTagNames(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}
