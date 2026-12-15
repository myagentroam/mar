---
name: speech-tools
description: Check requirements and troubleshoot speech scripts and local audio processing.
---

# Speech Tools

Run each speech script with `node` from the current working directory. In a hosted conversation, write results under `/workspace/output/`. Resolve the script path against the corresponding Skill’s `baseDirectory`:

- `cr-speech-tools-asr`: `scripts/mar-voice-asr.mjs` sends selected audio to OpenAI for transcription.
- `cr-speech-tools-tts`: `scripts/mar-voice-tts.mjs` sends selected text to OpenAI for speech synthesis.
- `cr-speech-tools-audio-processing`: use the Node’s bundled FFmpeg for local inspection and editing.

No additional packages are required for the two bundled speech scripts. Check `node --version` (Node.js 24 or later) and script availability on the execution Node. In a hosted conversation, the speech scripts need network access for the local settings service and the speech provider. For authentication or connection errors, check the affected API key and shared optional SOCKS5 proxy in Connector Management. Use dedicated, quota-limited keys: other commands in the same execution can use the handles to obtain raw keys and proxy credentials. Never print secrets or handles.

Only local editing and inspection require FFmpeg. If the Node does not advertise `ffmpeg`, ask the administrator to update or repair the Node. Otherwise use `run_command` with `login: false` to check `ffmpeg -version` and, for unsupported operations, `ffmpeg -filters` or `ffmpeg -encoders`. Report the failing check and affected operation. Do not install or substitute another executable.
