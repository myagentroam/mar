---
name: tts
description: List available voices or turn a short UTF-8 text file into spoken WAV audio with a default or requested voice.
---

# Text to speech

Use this Skill when the user explicitly asks to create spoken audio from text. The command sends the text to OpenAI Realtime for synthesis. Confirm the user intends to share the text when context is ambiguous.

Replace `<baseDirectory>` with this Skill’s `baseDirectory`. Keep the current working directory. In a hosted conversation, use the uploaded file’s actual path and write results under `/workspace/output/`.

For voice questions, run `node "<baseDirectory>/scripts/mar-voice-tts.mjs" --list-voices` and answer “Default: <defaultVoice>. Supported: <voices>.” This reads local settings only. Do not synthesize a sample unless asked.

Omit `--voice` to use the instance default. If the user specifies a voice, pass it for this recording only, for example `--voice marin`. If unavailable, offer the listed choices instead of silently substituting another voice.

```bash
node "<baseDirectory>/scripts/mar-voice-tts.mjs" --input ./narration.txt --output ./narration.wav
```

The command accepts a short UTF-8 text file of at most 2,000 Unicode code points and writes a new WAV file. It never overwrites an existing file, retries an uncertain request, or changes the saved default. The output is AI-generated speech; listen to it and review pronunciation before use in important material.
