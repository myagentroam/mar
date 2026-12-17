---
name: media-tools
description: Check requirements and troubleshoot speech scripts and local audio and video processing.
---

# Media Tools

Run each speech script with `node` from the current working directory. In a hosted conversation, write results under `/workspace/files/`. Resolve the script path against the corresponding Skill’s `baseDirectory`:

- `cr-media-tools-asr`: `scripts/mar-voice-asr.mjs` sends selected audio to OpenAI for transcription.
- `cr-media-tools-tts`: `scripts/mar-voice-tts.mjs` sends selected text to OpenAI for speech synthesis.
- `cr-media-tools-audio-processing`: use `ffmpeg` for local audio inspection and editing.
- `cr-media-tools-video-processing`: use `ffmpeg` for local video editing, frame extraction and subtitle handling.

Local processing requires neither speech key. For transcription or synthesis, configure the corresponding API key before use. A missing key affects only that service.

No additional packages are required for the two bundled speech scripts. Check `node --version` (Node.js 24 or later) and script availability on the execution Node. In a hosted conversation, the speech scripts need network access for the local settings service and the speech provider. For authentication or connection errors, check the affected API key and shared optional SOCKS5 proxy in Connector Management. Use dedicated, quota-limited keys: other commands in the same execution can use the handles to obtain raw keys and proxy credentials. Never print secrets or handles.

Only local editing and inspection require FFmpeg. Use `run_command` with `login: false` to check `ffmpeg -version` in the current environment. For unsupported operations, check `ffmpeg -filters` or `ffmpeg -encoders`. Report the failing check and affected operation.
