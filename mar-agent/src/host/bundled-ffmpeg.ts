import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Only the SDK dependency may supply a PATH directory or a sandbox mount. The
// media decoder's optional FFMPEG_BIN override is not a directory publication.
export function bundledFfmpegPath(): string {
  const directory = dirname(createRequire(import.meta.url).resolve('ffmpeg-static'));
  return join(directory, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
}
