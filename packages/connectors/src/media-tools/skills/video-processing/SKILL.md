---
name: video-processing
description: Use FFmpeg locally to analyze, trim, resize, compress, remux or join videos, detect scene changes, extract frames, handle subtitles, and prepare audio for transcription.
---

# Local video processing

Use `run_command` with `login: false` and invoke `ffmpeg` by name. Work only with authorized local files, not URLs or external playlists. Local FFmpeg operations require no upload or API key.

Inspect each input first. Read the input section on stderr for duration, track indices, dimensions, rotation, frame rate, codecs and languages. Select the requested tracks explicitly. Check `ffmpeg -encoders` or `ffmpeg -filters` when support is uncertain. If a required feature is missing, report the affected operation; do not install software or upload the file.

```bash
ffmpeg -nostdin -hide_banner -i "./input.mp4" -map 0:V:0 -t 0 -f null -
```

## Video analysis

Embedded subtitles, scene changes, and silence intervals can reveal content that sparse frame sampling misses. For audio-only output, use the audio-processing Skill. If speech matters, check whether a separate transcription Skill is available before offering to transcribe the extracted track.

## Editing

Use `-c copy` to change containers when the tracks are compatible. Stream copy avoids quality loss but may cut at a nearby keyframe. Re-encode for precise edits, resizing or burned subtitles. To reduce file size, try a short sample first: higher x264 CRF generally gives smaller files with less detail. Check the actual output size.

Choose the steps needed for the task. Quote paths, keep `-n`, and use new output files. In hosted conversations write results under `/workspace/files/`. These examples use the first non-cover video and optional first audio track; disclose omitted streams and lossy conversions. Adapt codecs to the target and installed build.

```bash
# Trim and transcode a 15-second clip starting at 30 seconds.
ffmpeg -nostdin -n -ss 30 -i "./input.mp4" -t 15 -map 0:V:0 -map '0:a:0?' -c:v libx264 -c:a aac -movflags +faststart "./clip.mp4"

# Fit the video inside a 16:9 canvas without stretching or cropping.
ffmpeg -nostdin -n -i "./input.mp4" -map 0:V:0 -map '0:a:0?' -vf "scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1" -c:v libx264 -crf 23 -pix_fmt yuv420p -c:a aac -b:a 128k "./delivery.mp4"

# Replace sound on a 46-second video. Match both duration values to the video track.
ffmpeg -nostdin -n -i "./input.mp4" -i "./narration.wav" -map 0:V:0 -map 1:a:0 -c:v copy -af apad=whole_dur=46 -c:a aac -t 46 "./dubbed.mp4"

# Extract a single frame at five seconds.
ffmpeg -nostdin -n -ss 5 -i "./input.mp4" -map 0:V:0 -frames:v 1 "./frame.png"

# Join two compatible clips with matching dimensions and one audio track each.
ffmpeg -nostdin -n -i "./first.mp4" -i "./second.mp4" -filter_complex "[0:V:0][0:a:0][1:V:0][1:a:0]concat=n=2:v=1:a=1[v][a]" -map '[v]' -map '[a]' -c:v libx264 -c:a aac "./joined.mp4"
```

The resize example assumes square pixels and ordinary SDR video. Keep the original aspect ratio; crop only when requested. For replacement audio, check that speech lines up at both the start and end.

For silent clips use video inputs only and `concat=n=2:v=1:a=0`. Resolve mismatched dimensions, timestamps or missing audio before joining; do not silently drop sound.

## Subtitles

Distinguish selectable subtitles from permanent burn-in. Text extraction is not OCR. Converting to SRT may lose styling. For burn-in check the `subtitles` filter and fonts, use a simple local filename and never interpolate untrusted paths into a filter expression.

```bash
ffmpeg -nostdin -n -i "./input.mkv" -map 0:s:0 -c:s srt "./captions.srt"
ffmpeg -nostdin -n -i "./input.mp4" -i "./captions.srt" -map 0:V:0 -map '0:a:0?' -map 1:s:0 -c copy -c:s mov_text "./selectable.mp4"
ffmpeg -nostdin -n -i "./input.mp4" -map 0:V:0 -map '0:a:0?' -vf subtitles=captions.srt -c:v libx264 -c:a copy "./burned.mp4"
```

## Verify

Inspect the beginning, transitions and end, not just the first frame.

Check exit status, stderr and the new file's size. Inspect the result again and verify expected duration, dimensions, streams and synchronization. For frames or burned captions check representative images when possible. Report the output path and any unverified properties. Never present an empty or partial output as complete.
