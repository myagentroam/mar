import { build } from 'esbuild';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';

// This control bundle deliberately has no compiler, factory, session, or
// Markdown host from the system under test. Only pass local test programs.
export async function renderReference(page: Page, source: string) {
  const bundle = await build({
    stdin: {
      contents:
        source +
        '\nimport {createRoot} from "react-dom/client";import {flushSync} from "react-dom";const el=document.createElement("div");const root=createRoot(el);flushSync(()=>root.render(<Example/>));document.body.append(el);el.id="reference";',
      loader: 'tsx',
      resolveDir: resolve(import.meta.dirname, '../../../packages/markdown-preview')
    },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }
  });
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  return page.locator('#reference');
}
