import { describe, expect, it, vi } from 'vitest';
import { loadMarkdownDiagramRenderer } from '../../../markdown-preview/src/util/markdown-diagram.js';
import { renderMarkdownMath } from '../../../markdown-preview/src/util/markdown-math.js';

// Fail only at the sanitizer boundary, after Mermaid and KaTeX have produced valid markup.
const sanitize = vi.hoisted(() => vi.fn());
vi.mock('dompurify', () => ({ default: { sanitize } }));

describe('Markdown fragment sanitization', () => {
  for (const failure of ['null', 'empty']) {
    it(`rejects a fragment when the sanitizer result is ${failure} so the host can keep the source`, async () => {
      sanitize.mockReturnValue(failure === 'null' ? null : { firstElementChild: null });
      const render = await loadMarkdownDiagramRenderer();
      await expect(render('flowchart LR; A --> B')).rejects.toThrow('Missing sanitized SVG');
      expect(() => renderMarkdownMath('1+2')).toThrow('Missing sanitized formula');
    });
  }
});
