import { describe, expect, it } from 'vitest';
import { markdownHeadingLine } from '@myagentroam/markdown-preview/heading';
import { parseMarkdownPreviewPreference } from '../../src/service/markdown-preview-preference-service.js';
import {
  isExternalMarkdownImageUrl,
  resolveConversationMarkdownPath,
  resolveMarkdownWorkspacePath
} from '../../src/util/markdown-preview.js';

describe('Markdown preview', () => {
  it('Default to a disabled watermark and tolerate malformed browser preferences', () => {
    expect(parseMarkdownPreviewPreference(null)).toEqual({
      watermarkEnabled: false,
      watermarkText: ''
    });
    expect(parseMarkdownPreviewPreference('{')).toEqual({
      watermarkEnabled: false,
      watermarkText: ''
    });
    expect(
      parseMarkdownPreviewPreference('{"watermarkEnabled":true,"watermarkText":"Internal"}')
    ).toEqual({ watermarkEnabled: true, watermarkText: 'Internal' });
    expect(parseMarkdownPreviewPreference('{"theme":"dark"}')).toEqual({
      watermarkEnabled: false,
      watermarkText: ''
    });
  });

  it('resolves hosted Markdown siblings in the document mount, not the host or workspace API', () => {
    expect(resolveConversationMarkdownPath('/tmp/report.md', 'plot%20A.png')).toBe(
      '/tmp/plot A.png'
    );
    expect(resolveConversationMarkdownPath('/workspace/files/docs/report.md', '../plot.png')).toBe(
      '/workspace/files/plot.png'
    );
    expect(resolveConversationMarkdownPath('files/docs/report.md', 'plot.png')).toBe(
      'files/docs/plot.png'
    );
    expect(
      resolveConversationMarkdownPath('files/docs/report.md', '/workspace/scratch/plot.png')
    ).toBe('/workspace/scratch/plot.png');
    expect(
      resolveConversationMarkdownPath('/tmp/report.md', '//other.test/plot.png')
    ).toBeUndefined();
    expect(resolveConversationMarkdownPath('/tmp/report.md', '../other.png')).toBeUndefined();
  });

  it('Resolve only relative paths within the current Workspace', () => {
    expect(resolveMarkdownWorkspacePath('docs/guide/readme.md', '../logo.svg')).toBe(
      'docs/logo.svg'
    );
    expect(resolveMarkdownWorkspacePath('/reports/a.md', 'image.png')).toBeUndefined();
    expect(resolveMarkdownWorkspacePath('C:/reports/a.md', 'image.png')).toBeUndefined();
    expect(resolveMarkdownWorkspacePath('readme.md', '../secret.md')).toBeUndefined();
    expect(resolveMarkdownWorkspacePath('readme.md', 'https://example.test')).toBeUndefined();
    expect(resolveMarkdownWorkspacePath('readme.md', '/etc/passwd')).toBeUndefined();
    expect(isExternalMarkdownImageUrl('https://example.test/image.png')).toBe(true);
    expect(isExternalMarkdownImageUrl('data:image/png;base64,abc')).toBe(false);
  });

  it('Decodes Markdown URL paths once before enforcing the Workspace boundary', () => {
    expect(resolveMarkdownWorkspacePath('docs/a.md', '图%20片.png')).toBe('docs/图 片.png');
    expect(resolveMarkdownWorkspacePath('a.md', '%E6%96%87.md')).toBe('文.md');
    expect(resolveMarkdownWorkspacePath('a.md', '%2520.md')).toBe('%20.md');
    for (const path of [
      '%2e%2e/other',
      '%2froot',
      '%5croot',
      'C%3A/secret',
      './C:/secret',
      'bad%00name',
      '%E0%A4'
    ])
      expect(resolveMarkdownWorkspacePath('a.md', path)).toBeUndefined();
  });

  it('Finds Chinese and formatted headings by their source line, ignoring fenced examples', () => {
    const content = [
      '# Report',
      '',
      '```md',
      '## 固定 1 秒窗口与最新 100 条复测',
      '```',
      '',
      '## 固定 **1** 秒窗口与最新 `100` 条复测',
      '',
      '## 固定 1 秒窗口与最新 100 条复测',
      '',
      'Setext',
      'Title',
      '------------'
    ].join('\n');
    const fragment = '固定-1-秒窗口与最新-100-条复测';
    expect(markdownHeadingLine(content, fragment)).toBe(7);
    expect(markdownHeadingLine(content, `${fragment}-1`)).toBe(9);
    expect(markdownHeadingLine(content, 'setext-title')).toBe(11);
    expect(markdownHeadingLine(content, 'missing')).toBeUndefined();
  });
});
