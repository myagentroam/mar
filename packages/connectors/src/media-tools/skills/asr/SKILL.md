---
name: asr
description: Transcribe speech from audio files or extracted video soundtracks for analysis, summaries, or transcripts.
---

# Voice transcription

Use this Skill when transcribing speech helps complete the task.

Replace `<baseDirectory>` with this Skill’s `baseDirectory`. Keep the current working directory. In a hosted conversation, use the actual path of the uploaded or generated input file and write results under `/workspace/files/`.

```bash
node "<baseDirectory>/scripts/mar-voice-asr.mjs" --input ./recording.wav --output ./transcript.txt
```

The command accepts one supported audio file up to 25 MiB and writes UTF-8 transcription text to a new output path. It never overwrites an existing file, automatically splits audio, retries an uncertain request, or changes the configured model. Review the transcript for errors before relying on it; transcription may be inaccurate.
