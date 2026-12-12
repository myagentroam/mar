---
name: voice-asr
description: Transcribe a user-selected audio file to a new UTF-8 text file.
---

# Voice transcription

Use `mar-voice-asr` when the user explicitly asks to transcribe an audio file. It uploads the selected file to OpenAI using the configured transcription service. Confirm the user intends to share the audio when context is ambiguous.

```bash
mar-voice-asr --input ./recording.wav --output ./transcript.txt
```

The command accepts one supported audio file up to 25 MB and writes UTF-8 transcription text to a new output path. It never overwrites an existing file, automatically splits audio, retries an uncertain request, or changes the configured model. Review the transcript for errors before relying on it; transcription may be inaccurate.
