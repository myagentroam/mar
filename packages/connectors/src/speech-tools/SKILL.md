---
name: speech-tools
description: Check requirements and troubleshoot speech scripts and local audio processing.
---

# Speech Tools

Run each speech script with `node` from the current working directory. In a hosted conversation, write results under `/workspace/output/`. Resolve the script path against the corresponding Skill’s `baseDirectory`:

- `cr-speech-tools-asr`: `scripts/mar-voice-asr.mjs` sends selected audio to OpenAI for transcription.
- `cr-speech-tools-tts`: `scripts/mar-voice-tts.mjs` sends selected text to OpenAI for speech synthesis.
- `cr-speech-tools-audio-processing`: `ffprobe` inspects local files; `ffmpeg` trims, converts and normalizes audio.

No additional packages are required for the two bundled speech scripts. Check `node --version` (Node.js 24 or later) and script availability on the execution Node. In a hosted conversation, the speech scripts need network access for the local settings service and the speech provider. For authentication or connection errors, check the affected API key and shared optional SOCKS5 proxy in Connector Management. Use dedicated, quota-limited keys: other commands in the same execution can use the handles to obtain raw keys and proxy credentials. Never print secrets or handles.

Only local audio processing requires FFmpeg. Node administrator example (Debian/Ubuntu, with authorization):

```bash
sudo apt-get install ffmpeg
ffmpeg -version
ffprobe -version
```

For unsupported operations, check `ffmpeg -filters` or `ffmpeg -encoders`. Report confirmed missing components and affected operations; a failed check alone does not establish absence.
