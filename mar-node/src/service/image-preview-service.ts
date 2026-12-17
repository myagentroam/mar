import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { ImagePreviewOptions } from '@myagentroam/protocol';

export const MAX_IMAGE_PREVIEW_SOURCE_BYTES = 32 * 1024 * 1024;
export const MAX_GIF_PREVIEW_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_PENDING = 16;
const MAX_PENDING_BYTES = 64 * 1024 * 1024;

export interface ImagePreview {
  readonly mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/avif' | 'image/gif';
  readonly dataBase64: string;
  readonly resized: boolean;
}

export function imagePreviewSourceLimit(options: ImagePreviewOptions): number {
  return 'originalGif' in options ? MAX_GIF_PREVIEW_SOURCE_BYTES : MAX_IMAGE_PREVIEW_SOURCE_BYTES;
}

/** Sources must be read through their original authorization boundary before every call. */
export class ImagePreviewService {
  private readonly cache = new Map<
    string,
    { readonly bytes: Buffer; readonly mime: ImagePreview['mime']; readonly resized: boolean }
  >();
  private readonly pending = new Map<string, Promise<ImagePreview>>();
  private cacheBytes = 0;
  private pendingBytes = 0;
  private tail: Promise<void> = Promise.resolve();

  async create(bytes: Buffer, options: ImagePreviewOptions): Promise<ImagePreview> {
    if (bytes.length === 0) throw new Error('IMAGE_PREVIEW_INVALID');
    if (bytes.length > imagePreviewSourceLimit(options)) throw new Error('IMAGE_PREVIEW_TOO_LARGE');
    if ('originalGif' in options) {
      const signature = bytes.toString('latin1', 0, 6);
      if (signature !== 'GIF87a' && signature !== 'GIF89a')
        throw new Error('IMAGE_PREVIEW_INVALID');
      return { mime: 'image/gif', dataBase64: bytes.toString('base64'), resized: false };
    }
    const key = createHash('sha256')
      .update(`${options.maxWidth}x${options.maxHeight}\0`)
      .update(bytes)
      .digest('hex');
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return {
        mime: cached.mime,
        dataBase64: cached.bytes.toString('base64'),
        resized: cached.resized
      };
    }
    const current = this.pending.get(key);
    if (current !== undefined) return current;
    if (this.pending.size >= MAX_PENDING || this.pendingBytes + bytes.length > MAX_PENDING_BYTES)
      throw new Error('IMAGE_PREVIEW_BUSY');
    this.pendingBytes += bytes.length;
    const result = this.tail.then(async (): Promise<ImagePreview> => {
      let output: Buffer;
      let mime: ImagePreview['mime'];
      let resized: boolean;
      try {
        const pipeline = sharp(bytes, { limitInputPixels: 64 * 1024 * 1024, pages: 1 });
        const metadata = await pipeline.metadata();
        const rotated = [5, 6, 7, 8].includes(metadata.orientation ?? 1);
        const width = rotated ? metadata.height : metadata.width;
        const height = rotated ? metadata.width : metadata.height;
        if (width === undefined || height === undefined) throw new Error('IMAGE_PREVIEW_INVALID');
        resized = width > options.maxWidth || height > options.maxHeight;
        // Small thumbnails prioritize transfer size. Detail requests use the decoded
        // format, never a file extension or a caller-supplied MIME type.
        const thumbnail = options.maxWidth <= 320 && options.maxHeight <= 240;
        const format = metadata.format;
        const avif = format === 'heif' && metadata.compression === 'av1';
        if (thumbnail) mime = 'image/webp';
        else if (format === 'png') mime = 'image/png';
        else if (format === 'jpeg') mime = 'image/jpeg';
        else if (avif) mime = 'image/avif';
        else mime = 'image/webp';

        if (
          !thumbnail &&
          !resized &&
          (format === 'png' || format === 'jpeg' || format === 'webp' || avif)
        ) {
          // Metadata alone accepts truncated files. Decode to a tiny raw sink before caching.
          await pipeline.resize(1, 1, { fit: 'fill' }).raw().toBuffer();
          // Keep the original EXIF orientation; the browser applies it when displaying the image.
          output = bytes;
        } else {
          const scaled = pipeline.rotate().resize({
            width: options.maxWidth,
            height: options.maxHeight,
            fit: 'inside',
            withoutEnlargement: true
          });
          if (mime === 'image/png') output = await scaled.png().toBuffer();
          else if (mime === 'image/jpeg') output = await scaled.jpeg({ quality: 90 }).toBuffer();
          else if (mime === 'image/avif')
            output = await scaled.avif({ quality: 80, effort: 3 }).toBuffer();
          else output = await scaled.webp({ quality: thumbnail ? 85 : 90, effort: 3 }).toBuffer();
        }
      } catch {
        throw new Error('IMAGE_PREVIEW_INVALID');
      }
      if (output.length > MAX_IMAGE_PREVIEW_SOURCE_BYTES)
        throw new Error('IMAGE_PREVIEW_TOO_LARGE');
      // A single oversized detail must not evict every cached thumbnail.
      if (output.length > MAX_CACHE_BYTES)
        return { mime, dataBase64: output.toString('base64'), resized };
      this.cache.set(key, {
        bytes: output === bytes ? Buffer.from(output) : output,
        mime,
        resized
      });
      this.cacheBytes += output.length;
      while (this.cache.size > MAX_CACHE_ENTRIES || this.cacheBytes > MAX_CACHE_BYTES) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cacheBytes -= this.cache.get(oldest)!.bytes.length;
        this.cache.delete(oldest);
      }
      return { mime, dataBase64: output.toString('base64'), resized };
    });
    this.pending.set(key, result);
    // Serialize work without retaining the last base64 payload or rejection.
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    try {
      return await result;
    } finally {
      this.pending.delete(key);
      this.pendingBytes -= bytes.length;
    }
  }

  fromImage(image: unknown, options: ImagePreviewOptions): Promise<ImagePreview> {
    const source = image as { readonly dataBase64?: unknown } | null;
    if (typeof source?.dataBase64 !== 'string') throw new Error('IMAGE_PREVIEW_INVALID');
    if (Buffer.byteLength(source.dataBase64, 'base64') > imagePreviewSourceLimit(options))
      throw new Error('IMAGE_PREVIEW_TOO_LARGE');
    if (this.pendingBytes + Math.floor((source.dataBase64.length * 3) / 4) > MAX_PENDING_BYTES)
      throw new Error('IMAGE_PREVIEW_BUSY');
    return this.create(Buffer.from(source.dataBase64, 'base64'), options);
  }
}

export const imagePreviews = new ImagePreviewService();
