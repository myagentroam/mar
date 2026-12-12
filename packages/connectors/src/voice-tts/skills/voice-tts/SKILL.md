---
name: voice-tts
description: Create a spoken WAV recording from a short UTF-8 text file.
---

# Text to speech

Use `mar-voice-tts` when the user explicitly asks to create spoken audio from text. The command sends the text to OpenAI Realtime for synthesis. Confirm the user intends to share the text when context is ambiguous.

```bash
mar-voice-tts --input ./narration.txt --output ./narration.wav
```

The command accepts a short UTF-8 text file of at most 2,000 Unicode code points and writes a new WAV file. It never overwrites an existing file, retries an uncertain request, or changes the configured voice/model. The output is AI-generated speech; listen to it and review pronunciation before use in important material.
