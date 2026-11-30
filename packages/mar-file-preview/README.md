# MAR File Preview

Internal Vue workspace package for read-only file previews. The view and its per-instance service share an explicit, lazy renderer registry for images, audio/video, PDF, Word, Excel, PowerPoint and rendered Markdown.

```vue
<script setup lang="ts">
import { FilePreviewView } from '@myagentroam/mar-file-preview';

defineProps<{ file: File }>();
</script>

<template>
  <FilePreviewView :source="file" />
</template>
```

For other sources, pass `metadata` and a Blob, a borrowed `{ type: 'url', url }`, or `{ type: 'markdown', text }` with optional link and resource resolvers. A caller may instead provide an abortable function returning one of these inputs; unsupported types never invoke it. The preview revokes only object URLs it creates. The caller retains ownership of supplied URLs and access to files. The view expects a bounded height for image, PDF, Office and media surfaces.

This package does not authorize files, implement transport or downloads, or manage application windows. Loading and format errors are preview states; a host that exposes a download action renders it outside the preview. HTML browsing, source editing and Git Diff are not providers.

The view uses Vue and shared MAR UI controls. It is not a standalone npm distribution, but it can be used without the MAR workbench, Server or file APIs.
