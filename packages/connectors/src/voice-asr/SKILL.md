---
name: voice-asr
description: Check prerequisites and troubleshoot voice-asr.
---

# voice-asr

`cr-voice-asr-voice-asr` uses `mar-voice-asr` to transcribe a WAV recording in a regular workspace run. No additional packages are needed. The Node bundles the command and client.

Check that `node` and `mar-voice-asr` are available and that the input is readable and output directory writable. For authentication or connection errors, ask the owner to check the dedicated OpenAI API key and optional SOCKS5 proxy in Connector Management. Do not print secrets or handles, send test content or retry an uncertain request without authorization.
