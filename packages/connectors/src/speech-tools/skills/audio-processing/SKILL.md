---
name: audio-processing
description: Use FFmpeg locally to inspect, extract, trim, convert, resample or normalize audio, including preparing recordings for transcription and editing synthesized speech.
---

# Local audio processing

Use `exec` with existing `ffprobe` and `ffmpeg`. Use only authorized local media, not URLs or playlists. No API key or upload is needed. Report confirmed missing executables and affected operations; do not substitute a remote service.

Inspect the input first. For multiple tracks, select the requested audio stream instead of assuming the first one. Quote paths and use absolute paths or a `./` prefix.

```bash
ffprobe -v error -select_streams a -show_entries stream=index,codec_name,sample_rate,channels:format=duration,size -of json "./input.mp4"
```

Choose just the operation requested. Confirm the output path does not exist and keep `-n` to protect existing files. The examples select the first audio stream, omit video and discard container metadata.

```bash
# Extract a compact mono speech track for transcription, not a replacement for the original.
ffmpeg -nostdin -n -i "./input.mp4" -map 0:a:0 -vn -map_metadata -1 -ac 1 -ar 16000 -c:a flac "./speech.flac"

# Take 15 seconds starting at 30 seconds, preserving the source channel count.
ffmpeg -nostdin -n -i "./input.mp4" -ss 30 -t 15 -map 0:a:0 -vn -map_metadata -1 -c:a pcm_s16le "./clip.wav"

# Example single-pass loudness adjustment for narration; adapt targets to the request.
ffmpeg -nostdin -n -i "./narration.wav" -map 0:a:0 -vn -map_metadata -1 -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 48000 -c:a pcm_s16le "./normalized.wav"
```

Check for errors on stderr even on a zero exit status, confirm a new file was created and probe the result with the same fields. Verify duration, codec, channels and size before reporting the output path. Do not treat partial output as success. Before a separately requested transcription, check the 25 MiB limit; agree on segment boundaries for oversized files. Local editing alone does not authorize transcription or synthesis.
