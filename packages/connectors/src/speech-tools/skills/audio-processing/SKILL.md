---
name: audio-processing
description: Use bundled FFmpeg locally to inspect, extract, trim, convert, resample or normalize audio, including preparing recordings for transcription and editing synthesized speech.
---

# Local audio processing

Use only the Node’s bundled `ffmpeg`. Run each command with `run_command` and `login: false` to avoid login profile aliases and functions. If it is not listed in the execution’s available commands or cannot run, stop and report the problem. If the session overrides PATH or the command resolves to a different installation, stop rather than using a substitute. Use only authorized local media, not URLs or playlists. No API key or upload is needed.

Inspect the input first. Read the input section on stderr for approximate duration and audio streams (index, codec, sample rate and channel layout). The null output writes no file. For multiple tracks, select the requested audio stream instead of assuming the first one. Quote paths and use absolute paths or a `./` prefix.

```bash
ffmpeg -nostdin -hide_banner -i "./input.mp4" -map 0:a -t 0 -f null -
```

Choose just the operation requested. Confirm the output path does not exist and keep `-n` to protect existing files. In a hosted conversation, replace the examples’ relative output paths with new files under `/workspace/output/`. The examples select the first audio stream, omit video and discard container metadata.

```bash
# Extract a compact mono speech track for transcription, not a replacement for the original.
ffmpeg -nostdin -n -i "./input.mp4" -map 0:a:0 -vn -map_metadata -1 -ac 1 -ar 16000 -c:a flac "./speech.flac"

# Take 15 seconds starting at 30 seconds, preserving the source channel count.
ffmpeg -nostdin -n -i "./input.mp4" -ss 30 -t 15 -map 0:a:0 -vn -map_metadata -1 -c:a pcm_s16le "./clip.wav"

# Example single-pass loudness adjustment for narration; adapt targets to the request.
ffmpeg -nostdin -n -i "./narration.wav" -map 0:a:0 -vn -map_metadata -1 -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 48000 -c:a pcm_s16le "./normalized.wav"
```

Check for errors on stderr even on a zero exit status, confirm a new nonempty file was created and repeat the inspection on it. Verify approximate duration, codec, sample rate and channels before reporting the output path. Do not treat partial output as success. Before a separately requested transcription, check the 25 MiB limit; agree on segment boundaries for oversized files. Local editing alone does not authorize transcription or synthesis.
