---
name: imagegen
description: Check prerequisites and troubleshoot imagegen.
---

Check that `openai_imagegen` appears in this connector's tool summary. The tool is directly available. Load the image workflow with `skill_load({name:"cr-imagegen-imagegen"})`. No local image CLI is required.

For authentication errors, ask the owner to check the selected provider, API key or Codex OAuth authorization in Connector Management. For transport failures, check Node connectivity and the configured proxy. Do not read secrets, change providers or send a paid test request without authorization.
