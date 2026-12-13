---
name: asr
description: Transcribe a user-selected audio file to a new UTF-8 text file.
---

# Voice transcription

Use this Skill when the user explicitly asks to transcribe an audio file. It uploads the selected file to OpenAI using the configured transcription service. Confirm the user intends to share the audio when context is ambiguous.

Replace `<baseDirectory>` with this Skill’s `baseDirectory`. Keep the current working directory. In a hosted conversation, use the uploaded file’s actual path and write results under `/workspace/output/`.

```bash
node "<baseDirectory>/scripts/mar-voice-asr.mjs" --input ./recording.wav --output ./transcript.txt
```

The command accepts one supported audio file up to 25 MiB and writes UTF-8 transcription text to a new output path. It never overwrites an existing file, automatically splits audio, retries an uncertain request, or changes the configured model. Review the transcript for errors before relying on it; transcription may be inaccurate.
