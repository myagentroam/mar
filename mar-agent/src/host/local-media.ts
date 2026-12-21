import { ffmpegInput } from './ffmpeg-input.js';
import ffmpegPath from 'ffmpeg-static';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { AgentError } from '../error.js';
import type { WorkspacePathResolver } from '../tools/shared/path-resolver.js';
import type { LocalProcessExecutor } from '../process/contracts.js';
import type { HostMediaPort, HostMediaSource, FrameSelection } from '../tools/media-contract.js';
import { spectrogram, spectrumPixels } from './spectrogram.js';
import { sampleRate as spectrumRate } from './spectrum-analysis.js';
import type { MediaBytes, MediaFrame } from '../model/media.js';

const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,mp3,wav';
const maxFrames = 64;
const maxFrameStats = maxFrames * 128; // One bounded timing record per JPEG.
const maxPayload = 12 * 1024 * 1024 - 1024;
function invalid(reason: string): never {
  throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', reason);
}
function tooLarge(): never {
  throw new AgentError(
    'MAR_AGENT_TOOL_OUTPUT_LIMIT',
    'Media exceeds the read limit. Request a shorter range, smaller frames or lower frame rate.'
  );
}
async function executable(path: unknown = ffmpegPath): Promise<string> {
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error();
    await access(path, constants.X_OK);
    return path;
  } catch {
    throw new AgentError(
      'MAR_AGENT_TOOL_NOT_AVAILABLE',
      'The bundled FFmpeg executable is unavailable. Check the installation and execute permissions.'
    );
  }
}
function identity(s: Awaited<ReturnType<typeof stat>>) {
  if (!s.isFile()) invalid('Expected a regular media file.');
  return `${s.birthtimeMs}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}
function filters(
  width: number,
  height: number,
  spec: FrameSelection,
  count: number,
  start: number,
  reservedPixels: number
) {
  const c = spec.crop ?? { x: 0, y: 0, width, height };
  const size = spec.size ?? c;
  if (c.x + c.width > width || c.y + c.height > height)
    invalid('Crop is outside the displayed video.');
  if (
    count < 1 ||
    size.width * size.height > 16777216 ||
    count * size.width * size.height + reservedPixels > 67108864
  )
    tooLarge();
  // Compare against the same absolute grid as splitFrames, before rounding to
  // ticks. For a 1/N time base, divide PTS by N: multiplying by a rounded 1/N
  // can put an exact cut one floating-point step after its sample.
  const sourceTime = 'if(eq(TB,1/round(1/TB)),PTS/round(1/TB),T)';
  const nearest = `round((T-${start})*${spec.fps})`;
  const firstSlot = `ld(0)+gt(${sourceTime},${start}+ld(0)/${spec.fps})`;
  return [
    // Encode slot k inside (k-1, k] on a synthetic one-second grid. Even a
    // coarse time base must leave room for truncation before fps rounds up.
    "settb='intb/ceil(4*intb)'",
    `setpts='st(0,${nearest});(${firstSlot}-0.5)/TB'`,
    'fps=1:start_time=0:round=up',
    `crop=${c.width}:${c.height}:${c.x}:${c.y}:exact=1`,
    `scale=${size.width}:${size.height}`
  ].join(',');
}
// The MJPEG muxer writes one packet per sample. Its stats retain the input PTS
// even when the fps filter repeats a frame or pads a delayed video track.
function splitFrames(data: Buffer, stats: string, start: number, end: number, fps: number) {
  const frames: MediaFrame[] = [];
  let offset = 0;
  if (!data.length) invalid('No frames available for this interval.');
  for (const row of stats.trim().split(/\r?\n/)) {
    const match = /^(\d+) (-?\d+) (\d+)\/(\d+) (\d+)$/.exec(row);
    if (!match) invalid('Missing video frame timing.');
    const [, slot, pts, numerator, denominator, packetBytes] = match;
    const sample = start + Number(slot) / fps;
    const sourceTime = (Number(pts) * Number(numerator)) / Number(denominator);
    const size = Number(packetBytes);
    if (!Number.isSafeInteger(Number(pts)) || !Number(numerator) || !Number.isFinite(sourceTime))
      invalid('Invalid video frame timing.');
    const bytes = data.subarray(offset, offset + size);
    if (
      bytes.length !== size ||
      size < 4 ||
      bytes.readUInt16BE(0) !== 0xffd8 ||
      bytes.readUInt16BE(size - 2) !== 0xffd9
    )
      invalid('Incomplete video frame.');
    offset += size;
    // A late video track can be padded backwards by fps. Keep its first frame
    // only at its real onset and collapse padding, without shifting later slots.
    const timestampSeconds = Math.max(sample, sourceTime);
    if (timestampSeconds >= end || timestampSeconds <= (frames.at(-1)?.timestampSeconds ?? -1))
      continue;
    frames.push({
      timestampSeconds,
      mimeType: 'image/jpeg',
      byteSize: size,
      dataBase64: bytes.toString('base64')
    });
  }
  if (offset !== data.length) invalid('Incomplete video frame timing.');
  if (!frames.length) invalid('No frames available for this interval.');
  return frames;
}

/** Only the Host resolves files and launches decoders, using the same executor as local tools. */
export class LocalMedia implements HostMediaPort {
  constructor(
    private readonly paths: WorkspacePathResolver,
    private readonly executor: LocalProcessExecutor,
    private readonly mounted: boolean
  ) {}
  async open(
    input: Parameters<HostMediaPort['open']>[0],
    signal: AbortSignal
  ): Promise<HostMediaSource> {
    signal.throwIfAborted();
    const decoder = await executable();
    const file = 'path' in input ? await this.paths.resolveWithDisplay(input.path) : undefined;
    const bytes = 'audio' in input ? Buffer.from(input.audio.dataBase64!, 'base64') : undefined;
    const original = file ? await stat(file.physicalPath) : undefined;
    const stamp = original && identity(original);
    const check = async () => {
      if (file && identity(await stat(file.physicalPath)) !== stamp)
        invalid('Source changed. Open the media again.');
    };
    const source = file ? (this.mounted ? file.displayPath : file.physicalPath) : 'pipe:0';
    const run = async (
      args: string[],
      limit: number,
      abort: AbortSignal,
      mode: 'probe' | 'audio' | 'video' = 'audio',
      consume?: (chunk: Buffer) => void
    ) => {
      const probe = mode === 'probe';
      abort.throwIfAborted();
      await check();
      const deadline = AbortSignal.any([abort, AbortSignal.timeout(30000)]);
      const child = await this.executor.spawn({
        command: decoder,
        args: [
          '-v',
          probe ? 'info' : mode === 'video' ? 'quiet' : 'error',
          '-hide_banner',
          '-nostats',
          '-protocol_whitelist',
          file ? 'file' : 'pipe',
          '-format_whitelist',
          formats,
          ...args
        ],
        cwd: this.paths.root,
        environment: {},
        shell: false,
        detached: process.platform !== 'win32',
        signal: deadline,
        ...(this.mounted && !decoder.startsWith('/usr/')
          ? { runtimeDirectories: [dirname(decoder)] }
          : {})
      });
      const chunks: Buffer[] = [];
      let total = 0;
      const stop = () => {
        child.kill('SIGKILL');
      };
      deadline.addEventListener('abort', stop, { once: true });
      try {
        const exit = new Promise<number | null>((resolve, reject) => {
          child.once('error', () =>
            reject(
              new AgentError('MAR_AGENT_HOST_OPERATION_FAILED', 'Unable to start media decoder.')
            )
          );
          child.once('close', resolve);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(bytes);
        const [output, secondary] = probe
          ? [child.stderr, child.stdout]
          : [child.stdout, child.stderr];
        let stats = '';
        if (mode === 'video')
          secondary.on('data', (chunk: Buffer) => {
            if (stats.length <= maxFrameStats) stats += chunk.toString('ascii');
            if (stats.length > maxFrameStats) stop();
          });
        else secondary.resume();
        output.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > limit) stop();
          else if (consume) consume(chunk);
          else chunks.push(chunk);
        });
        if (deadline.aborted) stop();
        const status = await exit;
        abort.throwIfAborted();
        if (total > limit || stats.length > maxFrameStats) tooLarge();
        if (status !== 0)
          invalid(
            deadline.aborted
              ? 'Media decoder timed out.'
              : 'Cannot decode this local media format or interval.'
          );
        await check();
        return { data: consume ? Buffer.alloc(0) : Buffer.concat(chunks, total), stats };
      } finally {
        deadline.removeEventListener('abort', stop);
      }
    };
    const { data: header } = await run(
      ['-i', source, '-map', '0:v?', '-map', '0:a?', '-t', '0', '-c', 'copy', '-f', 'null', '-'],
      256 * 1024,
      signal,
      'probe'
    );
    const { video, audio, durationSeconds, width, height, fps } = ffmpegInput(
      header.toString(),
      'audio' in input ? input.audio.durationSeconds : undefined
    );
    const hasAudio = !!audio;
    return {
      width,
      height,
      fps,
      durationSeconds,
      hasAudio,
      read: async (spec, abort) => {
        const { startSeconds: start, endSeconds: end } = spec;
        const seconds = end - start;
        if (!(start >= 0 && start < end && end <= durationSeconds))
          invalid('Invalid media interval.');
        if (spec.spectrogram && (!video || !audio))
          invalid('Expected a video with an audio track.');
        // Account for endpoint rounding at the scale of the playback clock, not
        // a fixed grace period that could admit a genuinely shorter interval.
        const rounding = Number.EPSILON * end;
        if (
          (spec.spectrogram || (spec.audio && audio)) &&
          (seconds > 1200 + rounding || seconds < 0.0125 - rounding)
        )
          invalid('Request an audio interval between 0.0125 and 1200 seconds.');
        let remaining = maxPayload;
        let frames: MediaFrame[] = [];
        if (spec.frames && video) {
          // Count the same half-open grid as splitFrames. Multiplying duration by
          // fps can round away the last slot, including the first over budget.
          let count = 0;
          while (start + count / spec.frames.fps < end) {
            if (count === maxFrames) tooLarge();
            count++;
          }
          const filter = filters(
            width,
            height,
            spec.frames,
            count,
            start,
            spec.spectrogram ? spectrumPixels : 0
          );
          // Seek only for efficiency. Decode from the preceding keyframe on the
          // file timeline so the frame already visible at start is not discarded.
          const { data, stats } = await run(
            [
              '-nostdin',
              '-threads',
              '2',
              '-copyts',
              '-start_at_zero',
              '-noaccurate_seek',
              ...(start > 1 ? ['-ss', (start - 1).toFixed(6)] : []),
              '-i',
              source,
              '-fps_mode',
              'passthrough',
              '-stats_mux_pre',
              'pipe:2',
              '-stats_mux_pre_fmt',
              '{pts} {ptsi} {tbi} {size}',
              '-map',
              `0:${video.index}`,
              '-vf',
              filter,
              '-frames:v',
              String(count),
              '-threads',
              '2',
              '-q:v',
              '6',
              '-f',
              'mjpeg',
              'pipe:1'
            ],
            remaining,
            abort,
            'video'
          );
          frames = splitFrames(data, stats, start, end, spec.frames.fps);
          remaining -= data.length;
        }
        if (!audio || (!spec.audio && !spec.spectrogram)) return { frames };
        const channels = audio.channels;
        const prefix = [
          '-nostdin',
          '-threads',
          '2',
          ...(file ? ['-ss', String(start)] : []),
          '-i',
          source,
          ...(file ? [] : ['-ss', String(start)]),
          '-t',
          String(seconds),
          '-map',
          `0:${audio.index}`
        ];
        const result: { frames: MediaFrame[]; spectrogram?: MediaBytes } = { frames };
        if (spec.spectrogram) {
          const plot = spectrogram(start, end, channels);
          // Input seeking rebases PTS to the requested origin. Preserve late starts
          // and timestamp gaps as silence instead of moving a sound onto an earlier frame.
          await run(
            [
              ...prefix,
              '-af',
              `aresample=${spectrumRate}:async=1:first_pts=0:min_hard_comp=0.001`,
              '-ac',
              String(channels),
              '-f',
              's16le',
              'pipe:1'
            ],
            Math.ceil(seconds * spectrumRate) * channels * 2,
            abort,
            'audio',
            plot.write
          );
          const png = await plot.render(abort);
          abort.throwIfAborted();
          remaining -= png.length;
          if (remaining < 0) tooLarge();
          result.spectrogram = {
            mimeType: 'image/png',
            byteSize: png.length,
            dataBase64: png.toString('base64')
          };
        }
        if (!spec.audio) return result;
        // One compressed, streamable M4A profile for recordings and video soundtracks.
        // Preserve stereo separation without forwarding arbitrary multichannel layouts.
        const sampleRate = 24000;
        if (seconds * sampleRate * channels * 2 > 48 * 1048576) tooLarge();
        const { data } =
          bytes &&
          'audio' in input &&
          input.audio.mimeType === 'audio/mp4' &&
          input.audio.sampleRate === sampleRate &&
          input.audio.channels === channels &&
          start === 0 &&
          end === durationSeconds
            ? { data: bytes }
            : await run(
                [
                  ...prefix,
                  // A short soundtrack can end before the requested video interval.
                  // Reject header-only M4A output rather than publishing it as audio.
                  '-abort_on',
                  'empty_output',
                  '-map_metadata',
                  '-1',
                  '-map_chapters',
                  '-1',
                  '-ac',
                  String(channels),
                  '-ar',
                  String(sampleRate),
                  '-c:a',
                  'aac',
                  '-b:a',
                  channels === 1 ? '48k' : '80k',
                  '-movflags',
                  '+frag_keyframe+empty_moov+default_base_moof',
                  '-f',
                  'mp4',
                  'pipe:1'
                ],
                remaining,
                abort
              );
        abort.throwIfAborted();
        await check();
        if (!data.length || data.length > remaining) tooLarge();
        return {
          ...result,
          audio: {
            startSeconds: start,
            durationSeconds: seconds,
            sampleRate,
            channels,
            mimeType: 'audio/mp4',
            byteSize: data.length,
            dataBase64: data.toString('base64')
          }
        };
      }
    };
  }
}
