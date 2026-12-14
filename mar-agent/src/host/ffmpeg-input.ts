import { AgentError } from '../error.js';

// FFmpeg prints rounded source rates and durations. Only consume its input section;
// output stream numbers and arbitrary metadata must never select a decoder argument.
export function ffmpegInput(header: string, knownDuration?: number) {
  const input = header.split(/^(?:Stream mapping:|Output #)/m, 1)[0]!;
  const time = /^ {2}Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/m.exec(input);
  const durationSeconds =
    knownDuration ?? (time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0);
  const streams = input.split(/(?=^ {2}Stream #0:)/m).flatMap((section) => {
    const match =
      /^ {2}Stream #0:(\d+)(?:\[[^\]\r\n]+\])?(?:\([^\r\n)]*\))?: (Audio|Video): (.*)/.exec(
        section
      );
    if (!match || match[3]!.includes('(attached pic)')) return [];
    return [{ index: Number(match[1]), type: match[2], details: match[3]!, section }];
  });
  const select = (type: string) =>
    streams.find((s) => s.type === type && s.details.includes('(default)')) ??
    streams.find((s) => s.type === type);
  const video = select('Video'),
    sound = select('Audio');
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || (!video && !sound))
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      'Media duration or tracks are unavailable.'
    );
  const audio = sound && {
    index: sound.index,
    channels: /, mono(?:,| |$)/.test(sound.details) ? 1 : 2
  };
  const dimensions = /(?:, |^)(\d+)x(\d+)\b/.exec(video?.details ?? '');
  const rotated = /^\s*displaymatrix: rotation of -?(?:90|270)(?:\.0+)? degrees/m.test(
    video?.section ?? ''
  );
  const width = Number(dimensions?.[rotated ? 2 : 1] ?? 0),
    height = Number(dimensions?.[rotated ? 1 : 2] ?? 0);
  const fps = Number(/, ([\d.]+) (?:fps|tbr)\b/.exec(video?.details ?? '')?.[1] ?? 0);
  if (
    video &&
    (!Number.isFinite(fps) || fps <= 0 || !width || !height || width * height > 67108864)
  )
    throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Unsupported video parameters.');
  return { durationSeconds, width, height, fps, audio, video: video && { index: video.index } };
}
