---
name: audio-processing
description: Use FFmpeg locally to inspect, extract, trim, join, mix, convert, resample or normalize audio, including preparing recordings for transcription and editing synthesized speech.
---

# Local audio processing

Run `ffmpeg` by name with `run_command` and `login: false`. Use `ffmpeg -version` to check availability if needed. Use only authorized local media, not URLs or playlists. No API key or upload is needed.

Inspect the input first. Read the input section on stderr for approximate duration and audio streams (index, codec, sample rate and channel layout). The null output writes no file. For multiple tracks, select the requested audio stream instead of assuming the first one. Quote paths and use absolute paths or a `./` prefix.

```bash
ffmpeg -nostdin -hide_banner -i "./input.mp4" -map 0:a -t 0 -f null -
```

If a separate transcription Skill is available, check its file size, duration and format limits. Split larger recordings into segments within the limit and record each segment’s start time in the original recording.

Use `-c:a copy` for compatible track extraction without quality loss. Re-encode for precise cuts, resampling or filters. Keep the original sample rate and channels unless the task calls for a change. Use WAV or FLAC for further editing and a supported compressed format such as AAC in M4A for sharing.

Choose the steps needed for the task. Check that the output path is unused and keep `-n` to protect existing files. In a hosted conversation, replace the examples’ relative output paths with new files under `/workspace/files/`. The examples select the first audio stream, omit video and discard container metadata.

```bash
# Extract a compact mono speech track for transcription, not a replacement for the original.
ffmpeg -nostdin -n -i "./input.mp4" -map 0:a:0 -vn -map_metadata -1 -ac 1 -ar 16000 -c:a flac "./speech.flac"

# Take 15 seconds starting at 30 seconds, preserving the source channel count.
ffmpeg -nostdin -n -i "./input.mp4" -ss 30 -t 15 -map 0:a:0 -vn -map_metadata -1 -c:a pcm_s16le "./clip.wav"

# Example single-pass loudness adjustment for narration; adapt targets to the request.
ffmpeg -nostdin -n -i "./narration.wav" -map 0:a:0 -vn -map_metadata -1 -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 48000 -c:a pcm_s16le "./normalized.wav"
```

## Join or mix

Join clips to play them in order. Mix them to play together. Check which track should determine the duration.

```bash
# Join two stereo segments in order. Reset timestamps and match sample rates.
ffmpeg -nostdin -n -i "./first.wav" -i "./second.wav" -filter_complex "[0:a:0]aresample=48000,asetpts=PTS-STARTPTS[a];[1:a:0]aresample=48000,asetpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=0:a=1[out]" -map '[out]' -c:a flac "./joined.flac"

# Keep narration length. Lower music before mixing and leave peak headroom.
ffmpeg -nostdin -n -i "./narration.wav" -i "./music.wav" -filter_complex "[0:a:0]volume=0.75[voice];[1:a:0]volume=0.15[bed];[voice][bed]amix=inputs=2:duration=first:normalize=0[out]" -map '[out]' -c:a pcm_s24le "./mix.wav"
```

Adjust the example gains to suit the recording. If the result clips, reduce the levels and remix from the originals.

## Verify

Check transitions, speech intelligibility and endpoints when playback is available. Otherwise distinguish measured levels from listening checks. For suspected corruption decode the selected track with `-xerror -f null -` rather than relying on the header alone. Check for errors on stderr even on a zero exit status, confirm a new nonempty file was created and repeat the inspection on it. Verify approximate duration, codec, sample rate and channels before reporting the output path. Do not treat partial output as success.
