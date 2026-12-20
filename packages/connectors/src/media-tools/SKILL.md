---
name: media-tools
description: Check FFmpeg availability and troubleshoot local audio and video processing.
---

# Media Tools

- `cr-media-tools-audio-processing`: use `ffmpeg` for local audio inspection and editing.
- `cr-media-tools-video-processing`: use `ffmpeg` for local video editing, frame extraction and subtitle handling.

No additional packages or API keys are required beyond FFmpeg. Use `run_command` with `login: false` to check `ffmpeg -version` in the current environment. For unsupported operations, check `ffmpeg -filters` or `ffmpeg -encoders`. Report the failing check and affected operation.
