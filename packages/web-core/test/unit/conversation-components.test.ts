import {
  originalLocale,
  render,
  conversationItem,
  conversationTurn,
  timelineProps
} from './support/conversation-components-fixture.js';
import { readFileSync } from 'node:fs';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { serializeComposerTag } from '@myagentroam/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import type { Session } from '../../src/model/workbench.js';
import ConversationHeader from '../../src/view/conversation/ConversationHeader.vue';
import WorkspaceCollaborationButton from '../../src/view/workspace/WorkspaceCollaborationButton.vue';
import ConversationTimeline from '../../src/view/conversation/ConversationTimeline.vue';
import ConversationUserMessage from '../../src/view/conversation/ConversationUserMessage.vue';
import ConversationToolDetail from '../../src/view/conversation/tool-detail/ConversationToolDetail.vue';
import ConversationWorkProcess from '../../src/view/conversation/ConversationWorkProcess.vue';
import ConversationRecordIcon from '../../src/view/conversation/ConversationRecordIcon.vue';
import MarIcon from '../../../mar-ui/icons/MarIcon.vue';
import MessageAttachmentFiles from '../../src/view/composer/MessageAttachmentFiles.vue';
import { conversationItemLabel } from '../../src/util/conversation-presentation.js';

it('distinguishes image resize axes and omits an empty resize', async () => {
  for (const [resize, expected, absent] of [
    [{ maxWidth: 480 }, 'Max width: 480', 'Max height'],
    [{ maxHeight: 480 }, 'Max height: 480', 'Max width'],
    [{}, '', 'Resize:']
  ] as const) {
    const item = conversationItem('image', 'tool_call', {
      toolName: 'view_image',
      toolPresentation: { kind: 'IMAGE_VIEW', resize }
    });
    const html = await render(ConversationToolDetail, { item });
    if (expected) expect(html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ')).toContain(expected);
    expect(html).not.toContain(absent);
  }
  const originalSize = { sourceWidth: 800, sourceHeight: 600, width: 800, height: 600 };
  const image = (extra: Record<string, unknown>) =>
    conversationItem('image', 'tool_call', {
      toolName: 'view_image',
      toolPresentation: { kind: 'IMAGE_VIEW', ...originalSize, ...extra }
    });
  expect(await render(ConversationToolDetail, { item: image({}) })).not.toContain('Source size');
  expect(
    await render(ConversationToolDetail, { item: image({ resize: { maxWidth: 480 } }) })
  ).not.toContain('Source size');
  const different = await render(ConversationToolDetail, {
    item: image({ sourceWidth: 1280, sourceHeight: 960, width: 640, height: 480 })
  });
  expect(different).toContain('Source size');
  expect(different).toContain('1280');
  expect(different).toContain('960');
});
it('preserves fractional-second sleep durations rather than rounding them down', async () => {
  const item = conversationItem('sleep', 'tool_call', {
    toolName: 'sleep',
    toolPresentation: { kind: 'SLEEP', durationMs: 1200, elapsedMs: 2300 }
  });
  const html = await render(ConversationToolDetail, { item });
  expect(html).toContain('1200 ms');
  expect(html).toContain('2300 ms');
});
it('preserves generic public text, truncation, empty snapshots and legacy agent fallback', async () => {
  const generic = conversationItem('generic', 'tool_call', {
    toolName: 'custom',
    inputSummary: '  <input>\n  second\n',
    inputSummaryKey: 'nodeMessages.invalidRequest',
    inputTruncated: true,
    outputSummary: 'stale output',
    output: { blocks: [{ channel: 'TEXT', text: '  <result>\n  end\n' }], truncation: 'HEAD' },
    progressLabel: 'progress here',
    errorCode: 'FAIL',
    errorMessage: 'failure detail'
  });
  const html = await render(ConversationToolDetail, { item: generic });
  expect(html).toContain('  &lt;input&gt;\n  second\n');
  expect(html).toContain('  &lt;result&gt;\n  end\n');
  expect(html.indexOf('[Truncated]', html.indexOf('Output:'))).toBeLessThan(
    html.indexOf('&lt;result&gt;')
  );
  expect(html).toContain('progress here');
  expect(html).toContain('FAIL');
  expect(html).toContain('failure detail');
  expect(html).not.toContain('stale output');
  const empty = conversationItem('empty', 'tool_call', {
    toolName: 'unknown',
    outputSummary: 'stale output',
    output: { blocks: [] }
  });
  expect(await render(ConversationToolDetail, { item: empty })).not.toContain('stale output');
  const legacy = conversationItem('legacy', 'tool_call', {
    toolName: 'agent_wait',
    subagentOperation: 'STATUS',
    subagentId: 'peer-123',
    subagentModelName: 'legacy-model',
    inputSummary: 'legacy input'
  });
  const legacyHtml = await render(ConversationToolDetail, { item: legacy });
  expect(legacyHtml).toContain('peer-123');
  expect(legacyHtml).toContain('legacy-model');
  expect(legacyHtml).toContain('legacy input');
});
it('retains explicit empty search, failed image view output and input truncation without duplicated input', async () => {
  const search = conversationItem('empty-search', 'tool_call', {
    toolName: 'tool_search',
    inputSummary: 'private query record',
    inputTruncated: true,
    toolPresentation: { kind: 'TOOL_SEARCH', tools: [] }
  });
  const searchHtml = await render(ConversationToolDetail, { item: search });
  expect(searchHtml).toContain('No results');
  expect(searchHtml).toContain('Input:');
  expect(searchHtml).toContain('[Truncated]');
  expect(searchHtml).not.toContain('private query record');
  const failedImage = {
    ...conversationItem('failed-image', 'tool_call', {
      toolName: 'view_image',
      output: { blocks: [{ channel: 'TEXT', text: 'request rejected' }], truncation: 'SOURCE' },
      toolPresentation: { kind: 'IMAGE_VIEW' }
    }),
    status: 'FAILED'
  };
  const failedImageHtml = await render(ConversationToolDetail, { item: failedImage });
  expect(failedImageHtml).toContain('request rejected');
  expect(failedImageHtml.indexOf('request rejected')).toBeLessThan(
    failedImageHtml.indexOf('[Truncated]')
  );
});
it.each(['en-US', 'zh-CN'] as const)(
  'renders compact structured tool details without repeating inputs in %s',
  async (locale) => {
    localePreferenceService().setLocale(locale);
    try {
      for (const [kind, facts, expected] of [
        ['TOOL_SEARCH', { query: 'find tools', tools: ['alpha', 'beta'] }, 'alpha'],
        ['SLEEP', { durationMs: 1000, elapsedMs: 500, wakeReason: 'steer' }, '500'],
        [
          'IMAGE_VIEW',
          { path: '/fixture/a.png', mimeType: 'image/png', width: 10, height: 20 },
          '/fixture/a.png'
        ]
      ] as const) {
        const item = conversationItem(kind, 'tool_call', {
          toolName: kind.toLowerCase(),
          inputSummary: 'DUPLICATE INPUT',
          toolPresentation: { kind, ...facts },
          errorCode: 'EXAMPLE_ERROR'
        });
        const html = await render(ConversationToolDetail, { item });
        expect(html).toContain(expected);
        expect(html).toContain('EXAMPLE_ERROR');
        expect(html).not.toContain('DUPLICATE INPUT');
      }
    } finally {
      localePreferenceService().setLocale(originalLocale);
    }
  }
);
it.each(['en-US', 'zh-CN'] as const)(
  'heads associated Read content with its path and range in %s',
  async (locale) => {
    localePreferenceService().setLocale(locale);
    try {
      const item = conversationItem('read-heading', 'tool_call', {
        toolName: 'read',
        inputSummary: 'original read input',
        output: { blocks: [{ channel: 'TEXT', text: 'file content\n' }] },
        toolPresentation: {
          kind: 'READ',
          paths: ['src/fixture.ts'],
          results: [
            {
              path: 'src/fixture.ts',
              startLine: 8,
              endLine: 9,
              contentRange: { channel: 'TEXT', start: 0, end: 13 }
            }
          ]
        }
      });
      const html = await render(ConversationToolDetail, { item, readPath: 'src/fixture.ts' });
      expect(html).toContain('src/fixture.ts · 8–9');
      expect(html).toContain('file content\n');
      expect(html.indexOf('src/fixture.ts · 8–9')).toBeLessThan(html.indexOf('file content'));
      expect(html).not.toContain('original read input');
      expect(html).not.toContain('Output:');
    } finally {
      localePreferenceService().setLocale(originalLocale);
    }
  }
);
it.each(['en-US', 'zh-CN'] as const)(
  'associates each same-path Read body with its range in %s',
  async (locale) => {
    localePreferenceService().setLocale(locale);
    try {
      const first = 'first\n\nsecond';
      const other = 'other path output';
      const last = 'last';
      const output = `${first}${other}${last}`;
      const item = conversationItem('read-ranges', 'tool_call', {
        toolName: 'read',
        output: { blocks: [{ channel: 'TEXT', text: output }] },
        toolPresentation: {
          kind: 'READ',
          paths: ['src/fixture.ts', 'other.ts'],
          results: [
            {
              path: 'src/fixture.ts',
              startLine: 3,
              endLine: 5,
              contentRange: { channel: 'TEXT', start: 0, end: first.length }
            },
            {
              path: 'other.ts',
              startLine: 20,
              endLine: 20,
              contentRange: {
                channel: 'TEXT',
                start: first.length,
                end: first.length + other.length
              }
            },
            {
              path: 'src/fixture.ts',
              startLine: 9,
              endLine: 9,
              contentRange: {
                channel: 'TEXT',
                start: first.length + other.length,
                end: output.length
              }
            },
            { path: 'src/fixture.ts', startLine: 12, endLine: 12, empty: true },
            {
              path: 'src/fixture.ts',
              startLine: 15,
              endLine: 16,
              error: { code: 'ENOENT', message: 'not found' }
            }
          ]
        }
      });
      const html = await render(ConversationToolDetail, { item, readPath: 'src/fixture.ts' });
      const emptyStatus = locale === 'en-US' ? 'No output' : '无输出';
      expect(html).toContain('src/fixture.ts · 3–5, 9, 12, 15–16');
      expect(html).toContain(
        `Line range: 3–5\n${first}\n\nLine range: 9\n${last}\n\nLine range: 12\n${emptyStatus}\n\nLine range: 15–16\nENOENT: not found`
      );
      expect(html).not.toContain('行范围：');
      expect(html).not.toContain(other);
    } finally {
      localePreferenceService().setLocale(originalLocale);
    }
  }
);
it('falls back to the public output when Read line-range metadata is incomplete', async () => {
  const text = 'firstsecond';
  const item = conversationItem('read-unknown-range', 'tool_call', {
    toolName: 'read',
    output: { blocks: [{ channel: 'TEXT', text }] },
    toolPresentation: {
      kind: 'READ',
      paths: ['src/fixture.ts'],
      results: [
        {
          path: 'src/fixture.ts',
          startLine: 3,
          endLine: 3,
          contentRange: { channel: 'TEXT', start: 0, end: 5 }
        },
        { path: 'src/fixture.ts', contentRange: { channel: 'TEXT', start: 5, end: text.length } }
      ]
    }
  });
  const html = await render(ConversationToolDetail, { item, readPath: 'src/fixture.ts' });
  expect(html).toContain('Output:');
  expect(html).toContain(text);
  expect(html).not.toContain('Line range: 3');
  expect(html).not.toContain('src/fixture.ts · 3');
});
it.each(['en-US', 'zh-CN'] as const)(
  'shows Skill name and description without its input or output in %s',
  async (locale) => {
    localePreferenceService().setLocale(locale);
    try {
      const item = conversationItem('skill-description', 'tool_call', {
        toolName: 'skill',
        inputSummary: 'hidden input',
        output: {
          blocks: [{ channel: 'TEXT', text: 'hidden full skill body' }],
          truncation: 'SOURCE'
        },
        toolPresentation: {
          kind: 'SKILL',
          name: 'mar-web-spec',
          description: 'Design <plain> interfaces.\nPreserve this line.',
          source: '/private/source'
        }
      });
      const html = await render(ConversationToolDetail, { item });
      expect(html).toContain('mar-web-spec');
      expect(html).toContain('Design &lt;plain&gt; interfaces.\nPreserve this line.');
      expect(html).not.toContain('<plain>');
      for (const hidden of [
        'hidden input',
        'hidden full skill body',
        '/private/source',
        'Output:',
        '[Truncated]'
      ])
        expect(html).not.toContain(hidden);
    } finally {
      localePreferenceService().setLocale(originalLocale);
    }
  }
);
it('keeps Skill errors without using output as a missing description', async () => {
  const item = {
    ...conversationItem('failed-skill', 'tool_call', {
      toolName: 'skill',
      outputSummary: 'not a description',
      errorCode: 'SKILL_NOT_FOUND',
      errorMessage: '  Skill could not be loaded.\n  Check the catalog.\n',
      toolPresentation: { kind: 'SKILL', name: 'missing-skill' }
    }),
    status: 'FAILED' as const
  };
  const html = await render(ConversationToolDetail, { item });
  expect(html).toContain('missing-skill');
  expect(html).toContain('SKILL_NOT_FOUND');
  expect(html).toContain('  Skill could not be loaded.\n  Check the catalog.\n');
  expect(html).not.toContain('not a description');
  expect(html).not.toContain('Output:');
});
it('keeps a source-free control target in the heading without inventing command or exit fields', async () => {
  const item = conversationItem('wait-heading', 'command_execution', {
    command: '',
    toolPresentation: {
      kind: 'EXECUTION',
      execution: {
        kind: 'CONTROL',
        toolName: 'run_code_wait',
        action: 'poll',
        targetId: 'c_fixture'
      }
    }
  });
  const html = await render(ConversationToolDetail, { item });
  expect(html).toContain('run_code_wait · Poll · c_fixture');
  for (const missing of ['Command:', 'Code:', 'Output:', 'Exit '])
    expect(html).not.toContain(missing);
});
it.each([
  ['poll', 'Poll'],
  ['write', 'Write'],
  ['cancel', 'Cancel'],
  ['start', 'Start'],
  ['constructor', 'constructor']
])(
  'formats known control action %s without rewriting unknown native values',
  async (action, label) => {
    const item = conversationItem('control-action', 'command_execution', {
      toolPresentation: {
        kind: 'EXECUTION',
        execution: { kind: 'CONTROL', toolName: 'run_command_wait', action, targetId: 'p_fixture' }
      }
    });
    expect(await render(ConversationToolDetail, { item })).toContain(
      `run_command_wait · ${label} · p_fixture`
    );
  }
);
it.each(['HEAD', 'SOURCE'] as const)(
  'clears legacy %s truncation for complete and empty public snapshots',
  async (direction) => {
    localePreferenceService().setLocale('en-US');
    try {
      for (const blocks of [[{ channel: 'COMBINED', text: 'complete' }], []]) {
        const item = conversationItem('output', 'command_execution', {
          command: 'run',
          output: { blocks },
          toolPresentation: {
            kind: 'EXECUTION',
            execution: {
              kind: 'SHELL',
              output: [{ channel: 'COMBINED', text: 'old' }],
              truncation: { output: direction }
            }
          }
        });
        const html = await render(ConversationToolDetail, { item });
        expect(html).not.toContain('Truncated');
        expect(html).not.toContain('old');
        if (blocks.length) expect(html).toContain('complete');
      }
    } finally {
      localePreferenceService().setLocale(originalLocale);
    }
  }
);
it('marks a truncated wait source independently from a head-truncated output tail', async () => {
  localePreferenceService().setLocale('en-US');
  try {
    const item = conversationItem('wait', 'command_execution', {
      command: '',
      toolPresentation: {
        kind: 'EXECUTION',
        execution: {
          kind: 'CONTROL',
          toolName: 'run_command_wait',
          source: { kind: 'SHELL', text: 'partial command', truncated: true },
          output: [{ channel: 'STDOUT', text: 'output tail' }],
          truncation: { output: 'HEAD' }
        }
      }
    });
    const html = await render(ConversationToolDetail, { item });
    expect(html).toContain('Command:');
    expect(html).toContain('partial command');
    expect(html.indexOf('partial command')).toBeLessThan(html.indexOf('[Truncated]'));
    expect(html).toContain('Output:');
    expect(html).toContain('[Truncated]\noutput tail');
  } finally {
    localePreferenceService().setLocale(originalLocale);
  }
});
it.each(['SHELL', 'CODE'] as const)(
  'shows the original Tool first and the %s wait source separately',
  async (kind) => {
    const toolName = kind === 'SHELL' ? 'run_command_wait' : 'run_code_wait';
    const label = kind === 'SHELL' ? 'Command' : 'Code';
    const item = conversationItem('wait', 'command_execution', {
      command: '',
      toolPresentation: {
        kind: 'EXECUTION',
        execution: {
          kind: 'CONTROL',
          toolName,
          action: 'poll',
          targetId: 'target-1',
          source: { kind, text: 'original input', truncated: false },
          output: [{ channel: 'TEXT', text: 'result' }]
        }
      }
    });
    const html = await render(ConversationToolDetail, { item });
    expect(html).toContain(`${toolName} · Poll`);
    expect(html).toContain(`${label}:`);
    expect(html).toContain('original input');
    expect(html.indexOf(`${toolName} · Poll`)).toBeLessThan(html.indexOf('original input'));
    expect(html).not.toContain('Tool:');
    expect(html).not.toContain('Action:');
    expect(html).not.toContain(`Command: ${toolName}`);
  }
);
it.each(['en-US', 'zh-CN'] as const)(
  'uses the same truncation marker before HEAD and after SOURCE output in %s',
  async (locale) => {
    localePreferenceService().setLocale(locale);
    try {
      for (const [truncation, before] of [
        [{ output: 'HEAD' }, true],
        [{ output: 'SOURCE' }, false]
      ] as const) {
        const item = conversationItem('output', 'command_execution', {
          command: 'run',
          toolPresentation: {
            kind: 'EXECUTION',
            execution: {
              kind: 'SHELL',
              output: [{ channel: 'COMBINED', text: 'retained output' }],
              truncation
            }
          }
        });
        const html = await render(ConversationToolDetail, { item });
        expect(html).toContain(locale === 'en-US' ? 'Output:' : '输出:');
        expect(html).toContain('retained output');
        expect(html).toContain('[Truncated]');
        expect(html.indexOf('[Truncated]') < html.indexOf('retained output')).toBe(before);
      }
    } finally {
      localePreferenceService().setLocale(originalLocale);
    }
  }
);
it.each([
  [true, true],
  [false, true],
  [true, false],
  [false, false]
])(
  'keeps input truncation separate from output (source: %s, HEAD output: %s)',
  async (withSource, headOutput) => {
    const item = conversationItem('output', 'command_execution', {
      command: 'original input',
      toolPresentation: {
        kind: 'EXECUTION',
        execution: {
          kind: 'CODE',
          ...(withSource
            ? { source: { kind: 'CODE', text: 'original input', truncated: true } }
            : {}),
          output: [{ channel: 'TEXT', text: 'latest tail' }],
          truncation: { input: true, ...(headOutput ? { output: 'HEAD' } : {}) }
        }
      }
    });
    const html = await render(ConversationToolDetail, { item });
    expect(html).toContain('Code:');
    expect(html).toContain('original input');
    expect(html).toContain('Output:');
    expect(html).toContain('latest tail');
    expect([...html.matchAll(/\[Truncated\]/g)]).toHaveLength(headOutput ? 2 : 1);
    expect(html.indexOf('original input')).toBeLessThan(html.indexOf('[Truncated]'));
    expect(html.indexOf('[Truncated]')).toBeLessThan(html.indexOf('Output:'));
    expect(html.lastIndexOf('[Truncated]')).toBeLessThan(html.indexOf('latest tail'));
    expect(html).not.toContain('latest tail\n[Truncated]');
  }
);
it('preserves newlines and whitespace in execution output after the localized label', async () => {
  localePreferenceService().setLocale('zh-CN');
  try {
    const item = conversationItem('output', 'command_execution', {
      command: 'run',
      toolPresentation: {
        kind: 'EXECUTION',
        execution: {
          kind: 'CODE',
          output: [{ channel: 'TEXT', text: 'first\n  indented\n\nlast' }]
        }
      }
    });
    const html = await render(ConversationToolDetail, { item });
    expect(html).toContain('代码:');
    expect(html).toContain('run');
    expect(html).toContain('输出:');
    expect(html).toContain('first\n  indented\n\nlast');
  } finally {
    localePreferenceService().setLocale(originalLocale);
  }
});
it.each(['en-US', 'zh-CN'] as const)('localizes execution detail fields in %s', async (locale) => {
  localePreferenceService().setLocale(locale);
  try {
    const item = {
      ...conversationItem('declined', 'command_execution', {
        command: 'run',
        cwd: null,
        outputPreview: '',
        exitCode: null,
        truncated: false,
        toolPresentation: { kind: 'EXECUTION', execution: { kind: 'SHELL' } }
      }),
      status: 'DECLINED' as const
    };
    const html = await render(ConversationToolDetail, { item });
    expect(html).toContain(locale === 'en-US' ? 'Command:' : '命令:');
    expect(html).toContain('run');
    expect(html).not.toContain('Status:');
    expect(html).not.toContain('状态：');
  } finally {
    localePreferenceService().setLocale(originalLocale);
  }
});
it.each([false, true])(
  'only invokes a process content slot while open (active: %s)',
  async (active) => {
    const slot = vi.fn(() => h('div', 'Expensive process content'));
    const tooltipValues: unknown[] = [];
    const html = await render(
      ConversationWorkProcess,
      {
        block: {
          id: 'lazy-process',
          groupId: 'lazy-process',
          entries: [],
          partial: false,
          sealed: !active,
          active
        },
        synchronized: true
      },
      { default: slot },
      tooltipValues
    );
    expect(slot).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(html.includes('Expensive process content')).toBe(active);
    expect(html).toContain(`aria-expanded="${active}"`);
    expect(tooltipValues.filter(Boolean)).toEqual([]);
  }
);
it.each(['command_execution', 'tool_call'])(
  'does not mount closed %s group children as history grows',
  async (kind) => {
    const items = Array.from({ length: 200 }, (_, index) => ({
      ...conversationItem(
        `lazy-${index}`,
        kind,
        kind === 'command_execution'
          ? { command: `hidden-command-${index}` }
          : {
              toolName: 'read',
              toolPresentation: { kind: 'READ', paths: [`hidden-file-${index}.ts`] }
            }
      ),
      processGroup: { id: 'lazy', ...(index === 0 ? { isStart: true as const } : {}) }
    }));
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn(items)]
    });
    expect(html).toContain('conversation-record-group');
    expect(html).not.toContain('conversation-command-detail');
    expect(html).not.toContain('conversation-tool-detail');
    expect(html.match(/hidden-(?:command|file)-\d+(?:\.ts)?/gu)).toEqual([
      kind === 'command_execution' ? 'hidden-command-199' : 'hidden-file-199.ts'
    ]);
  }
);
it('uses shared decorative SVGs for reasoning, help and information', async () => {
  const reasoning = await renderToString(
    createSSRApp(ConversationRecordIcon, { kind: 'reasoning' })
  );
  expect(reasoning).toContain('mar-icon');
  expect(reasoning).toMatch(/viewBox="0 0 24 24"/iu);
  expect(reasoning).toContain('aria-hidden="true"');
  expect(reasoning).toContain('focusable="false"');
  expect(reasoning).toContain('fill="none" stroke="currentColor"');
  expect(reasoning.match(/<svg\b/gu)).toHaveLength(1);
  for (const name of ['info', 'help'] as const) {
    const html = await renderToString(createSSRApp(MarIcon, { name }));
    expect(html).toContain(`data-mar-icon="${name}"`);
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('<circle');
  }
});
describe('Message image attachment cards', () => {
  const image = {
    name: '原图 with spaces.png',
    mime: 'image/png',
    path: 'mar-attachment://00000000-0000-4000-8000-000000000001/原图 with spaces.png'
  };
  const text = {
    name: 'notes.txt',
    mime: 'text/plain',
    path: 'mar-attachment://00000000-0000-4000-8000-000000000002/notes.txt'
  };
  it('renders image thumbnails through the supplied resource URL and keeps other files as chips', async () => {
    const resource = vi.fn((path: string) => `/preview?${new URLSearchParams({ path })}`);
    const html = await render(MessageAttachmentFiles, {
      files: [image, text],
      imageResourceUrl: resource
    });
    expect(html).toContain('conversation-user-image');
    expect(html).toContain(
      `alt="${i18n.global.t('generated.conversationTimeline.imageAttachment')}"`
    );
    expect(html).not.toContain(image.name);
    expect(html).toContain('/preview?path=mar-attachment');
    expect(html).toContain('conversation-file-chip');
    expect(html).toContain('notes.txt');
    expect(resource).toHaveBeenCalledTimes(1);
    expect(resource).toHaveBeenCalledWith(image.path);
  });
  it('keeps a filename-free image placeholder when no resource resolver is available', async () => {
    const html = await render(MessageAttachmentFiles, { files: [image] });
    expect(html).not.toContain('<img');
    expect(html).not.toContain(image.name);
    expect(html).not.toContain('title=');
    expect(html).toContain('conversation-image-fallback');
    expect(html).toContain('conversation-file-attachment');
  });
});
it('shows loaded file changes after the latest final reply and hides the result on the next round', async () => {
  const turn = conversationTurn([
    {
      ...conversationItem('changed-file', 'file_change', {
        changes: [{ path: 'src/a.ts', change: 'MODIFIED', additions: 2, deletions: 1 }]
      }),
      processGroup: { id: 'change-process', isStart: true }
    },
    conversationItem('final-reply', 'assistant_message', { text: 'Final reply marker' })
  ]);
  const html = await render(ConversationTimeline, { ...timelineProps, turns: [turn] });
  expect(html).toContain('conversation-file-change-details');
  expect(html.indexOf('file-change-group')).toBeGreaterThan(html.indexOf('Final reply marker'));
  expect(html.match(/class="conversation-file-change-details"/gu)).toHaveLength(1);
  expect(html).not.toContain('conversation-file-change-list');
  const next = conversationTurn(
    [conversationItem('next-input', 'user_message', { text: 'Next round' })],
    {
      id: 'next-turn',
      runId: 'next-run',
      status: 'RUNNING'
    }
  );
  const history = await render(ConversationTimeline, { ...timelineProps, turns: [turn, next] });
  expect(history).toContain('Final reply marker');
  expect(history).not.toContain('conversation-file-change-details');
});
it('only enables Markdown caching for completed items in terminal turns and runs', async () => {
  const turns = [
    conversationTurn([conversationItem('complete', 'assistant_message', { text: 'complete' })]),
    conversationTurn(
      [conversationItem('stream', 'assistant_message', { text: 'stream' }, 'IN_PROGRESS')],
      { id: 'streaming-turn', runId: 'run-2', status: 'RUNNING' }
    ),
    conversationTurn([conversationItem('live-run', 'assistant_message', { text: 'live' })], {
      id: 'live-turn',
      runId: 'run-3'
    })
  ];
  const html = await render(ConversationTimeline, {
    ...timelineProps,
    turns,
    runs: [
      { id: 'run-1', status: 'SUCCEEDED' },
      { id: 'run-2', status: 'RUNNING' },
      { id: 'run-3', status: 'RUNNING' }
    ]
  });
  expect(html).toContain('data-cache-identity="session-1:turn-1:complete"');
  expect(html).not.toContain('data-cache-identity="session-1:streaming-turn:stream"');
  expect(html).not.toContain('data-cache-identity="session-1:live-turn:live-run"');
});
it('renders generated images as independent results using their projected preview URLs', async () => {
  const payload = {
    toolName: 'generate',
    toolCategory: 'IMAGE_GENERATION',
    result: 'Generated image'
  };
  const attachments = vi.fn(() => [{ name: 'generated.png', previewUrl: '/images/generated.png' }]);
  const html = await render(ConversationTimeline, {
    ...timelineProps,
    turns: [conversationTurn([conversationItem('generated', 'tool_call', payload)])],
    imageAttachments: attachments
  });
  expect(html).toContain(i18n.global.t('presentation.imageGeneration'));
  expect(html).toContain('conversation-user-image-attachments');
  expect(html).toContain('src="/images/generated.png"');
  expect(html).not.toContain('conversation-tool-group');
  expect(attachments).toHaveBeenCalledWith('run-1', payload);
});
it.each(['zh-CN', 'en-US'] as const)(
  'renders four independent tool presentations with collapsed details in %s',
  async (locale) => {
    localePreferenceService().setLocale(locale);
    const facts = [
      {
        kind: 'WEB_SEARCH',
        query: 'Original query',
        sourceCount: 1,
        sources: [
          { title: 'Original title', url: 'https://example.com/page', snippet: '<plain summary>' }
        ]
      },
      {
        kind: 'WEB_FETCH',
        requestUrl: 'https://request.example/',
        url: 'https://final.example/',
        title: 'Original page',
        mode: 'http'
      },
      { kind: 'SKILL', name: 'original-skill' },
      { kind: 'SLEEP', durationMs: 1800000, elapsedMs: 192000, wakeReason: 'subagent_message' }
    ];
    const items = facts.map((toolPresentation, index) =>
      conversationItem(`tool-${index}`, 'tool_call', {
        toolName: `native-${index}`,
        toolPresentation,
        inputSummary: 'Original input',
        outputSummary: 'Original output'
      })
    );
    items.push(
      conversationItem(
        'sleep-waiting',
        'tool_call',
        {
          toolName: 'sleep',
          toolPresentation: {
            kind: 'SLEEP',
            durationMs: 1800000,
            startedAt: new Date(2026, 9, 20, 14, 5).toISOString()
          }
        },
        'IN_PROGRESS'
      )
    );
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn(items)]
    });
    expect(html.match(/data-tool-presentation=/g)).toHaveLength(5);
    expect(html).toMatch(
      new RegExp(
        '<span[^>]*>' +
          (locale === 'zh-CN' ? '30 分钟 · 预计至 14:35' : '30 min · until about 14:35') +
          '</span>'
      )
    );
    expect(html).not.toContain('data-group-type="tool_group"');
    expect(html).toContain(locale === 'zh-CN' ? '网页搜索' : 'Web search');
    expect(html).toContain(locale === 'zh-CN' ? '已等待 3 分钟 12 秒' : 'Waited 3 min 12 sec');
    expect(html).not.toContain('href="https://example.com/page"');
    expect(html).not.toContain('&lt;plain summary&gt;');
    expect(html).not.toContain('<plain summary>');
    expect(html).not.toMatch(/<details[^>]*class="conversation-tool-presentation"[^>]*open/);
  }
);
it('renders ask and deny stops as unexecuted without vendor approval actions', async () => {
  localePreferenceService().setLocale('en-US');
  for (const action of ['ask', 'deny'] as const) {
    const blocked = {
      ...conversationItem(`stop-${action}`, 'tool_call', {}),
      permissionStop: {
        action,
        reason: 'The shared target needs a decision.',
        source: {
          sessionId: 'session',
          executionId: 'execution',
          callId: 'call',
          toolName: 'effect'
        }
      }
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([blocked])]
    });
    expect(html).toContain('Not executed');
    expect(html).toContain(blocked.permissionStop.reason);
    expect(html.includes('No live approval channel')).toBe(action === 'ask');
    expect(html).not.toContain('approval.respond');
  }
});

describe.each(['zh-CN', 'en-US'] as const)('public Conversation components (%s)', (locale) => {
  beforeEach(() => localePreferenceService().setLocale(locale));
  it('omits the default user heading and its container without interpreting ordinary text', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('plain-user', 'user_message', { text: 'You /goal Review' })
        ])
      ]
    });
    expect(html).not.toContain('conversation-item-heading');
    expect(html).toContain('You /goal Review');
    expect(html).toContain('conversation-message');
    expect(html).toContain('conversation-message-action mar-icon-button mar-icon-action');
  });
  it.each([
    { source: 'SCHEDULED', text: 'Scheduled input' },
    { text: '<mar_restart />Restarted input' },
    { text: serializeComposerTag('mar_goal_start', { objective: 'Review the result' }) },
    { text: serializeComposerTag('mar_goal_continue', { objective: 'Review the result' }) }
  ])('preserves special input headings for %j', async (payload) => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([conversationItem('special-user', 'user_message', payload)])]
    });
    expect(html).toContain('conversation-item-heading');
    expect(html).toContain(conversationItemLabel('user_message', payload));
    expect(html).not.toContain('mar_goal_');
    expect(html).not.toContain('mar_restart');
  });
  it.each([false, true])(
    'shows Goal headings with only real session sources (shared: %s)',
    async (shared) => {
      const goal = serializeComposerTag('mar_goal_start', { objective: 'Review the result' });
      const legacySelf = serializeComposerTag('mar_session_origin', {
        sessionId: 'session-1',
        name: 'Original session title',
        relation: 'other'
      });
      const other = serializeComposerTag('mar_session_origin', {
        sessionId: 'peer',
        name: 'Original session title',
        relation: 'other'
      });
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        ...(shared ? { sharerName: 'Shared session owner' } : {}),
        turns: [
          conversationTurn([
            conversationItem('self-goal', 'user_message', { text: goal }),
            conversationItem('legacy-goal', 'user_message', { text: `${goal}\n${legacySelf}` }),
            conversationItem('other-goal', 'user_message', { text: `${goal}\n${other}` })
          ])
        ]
      });
      const label = locale === 'zh-CN' ? '目标开始' : 'Goal started';
      const source = i18n.global.t('generated.conversationPresentation.messageFromOtherSession', {
        name: 'Original session title'
      });
      expect(
        Array.from(html.matchAll(/<strong[^>]*>([^<]*)<\/strong>/gu), (match) => match[1])
      ).toEqual([label, label, `${label} · ${source}`]);
      expect(html).toContain(
        i18n.global.t('generated.conversationPresentation.sessionSourceDetails', {
          sessionId: 'peer'
        })
      );
      expect(html).not.toContain('mar_session_origin');
      expect(html).not.toContain('Shared session owner');
    }
  );
  it('preserves a sharer identity even when its name equals the default user label', async () => {
    const name = i18n.global.t('generated.conversationPresentation.you');
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      sharerName: name,
      turns: [
        conversationTurn([conversationItem('owner', 'user_message', { text: 'Shared input' })])
      ]
    });
    expect(html).toContain('conversation-item-heading');
    expect(html).toMatch(new RegExp('<strong[^>]*>' + name + '</strong>'));
  });
  it.each([true, false])('renders channel attribution for share view: %s', async (shared) => {
    const channel = serializeComposerTag('mar_channel', {
      source: 'WEB_SHARE',
      channelId: 'share-one',
      senderId: 'visitor-one',
      name: 'Alice'
    });
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      ...(shared ? { sharerName: 'Owner' } : {}),
      turns: [
        conversationTurn([
          conversationItem('visitor-message', 'user_message', { text: channel + 'Hello' })
        ])
      ]
    });
    const title = i18n.global.t('generated.conversationPresentation.messageFromSource', {
      name: 'Alice'
    });
    expect(html).toMatch(new RegExp('<strong[^>]*>' + title + '</strong>'));
    expect(html).toContain('Hello');
    expect(html).not.toContain('mar_channel');
    expect(html).toContain(
      'aria-description="' +
        i18n.global.t('generated.conversationPresentation.webShareSourceDetails') +
        '"'
    );
    expect(html).not.toContain('channel-origin');
    expect(html).not.toContain('Owner');
    expect(html).not.toContain('share-one');
    expect(html).not.toContain('visitor-one');
  });
  it.each([true, false])(
    'renders stored session-origin snapshots without interpreting names or exposing tags (shared: %s)',
    async (shared) => {
      const sessionId = 'source-session-42';
      const historicalName = 'Reviewer <img src=x onerror=alert(1)>';
      const renamedSession = 'Reviewer after rename';
      const sessionOrigin = serializeComposerTag('mar_session_origin', {
        sessionId,
        name: historicalName
      });
      const steeredOrigin = serializeComposerTag('mar_session_origin', {
        sessionId: 'steer-session-7',
        name: 'Steering Agent'
      });
      const steer = serializeComposerTag('mar_steer', { message: 'Focus on the resume path.' });
      const attachments = serializeComposerTag('mar_attachments', {
        files: [
          {
            name: 'review-notes.txt',
            path: '.mar/temp-files/input/review-notes.txt',
            mime: 'text/plain'
          }
        ]
      });
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        ...(shared ? { sharerName: 'Owner' } : {}),
        turns: [
          conversationTurn([
            {
              ...conversationItem('normal-origin', 'user_message', {
                text: `Review the patch.\n${sessionOrigin}\n${attachments}`
              }),
              processGroup: { id: 'collaboration', isStart: true }
            },
            {
              ...conversationItem('steer-origin', 'user_message', {
                text: `${steer}\n${steeredOrigin}`
              }),
              processGroup: { id: 'collaboration' }
            },
            {
              ...conversationItem(
                'working',
                'tool_call',
                { toolName: 'agent_send', agentOperation: { action: 'SEND', targets: [] } },
                'IN_PROGRESS'
              ),
              processGroup: { id: 'collaboration' }
            },
            conversationItem('marctl-origin', 'user_message', {
              text: `Terminal input\n${serializeComposerTag('mar_session_origin', {})}`
            }),
            conversationItem('plain-input', 'user_message', { text: 'Unmarked input' })
          ])
        ]
      });

      const historicalLabel = i18n.global.t(
        'generated.conversationPresentation.messageFromSource',
        {
          name: historicalName
        }
      );
      expect(html).toContain('subagent-group');
      expect(html).not.toContain('Review the patch.');
      expect(html).not.toContain('review-notes.txt');
      expect(html).not.toContain('Steering Agent');
      const expanded = await render(ConversationUserMessage, {
        payload: { text: `Review the patch.\n${sessionOrigin}\n${attachments}` },
        images: [],
        copied: false,
        canRewind: false,
        canRollback: false,
        loading: false
      });
      expect(expanded).toContain(historicalLabel.replace('<', '&lt;').replace('>', '&gt;'));
      expect(expanded).not.toContain('<img src=x onerror=alert(1)>');
      expect(expanded).not.toContain(renamedSession);
      expect(expanded).toContain(
        `aria-description="${i18n.global.t(
          'generated.conversationPresentation.sessionSourceDetails',
          {
            sessionId
          }
        )}"`
      );
      expect(html).toContain(i18n.global.t('generated.conversationPresentation.messageFromMarctl'));
      expect(expanded).toContain('Review the patch.');
      expect(html).not.toContain('Focus on the resume path.');
      expect(expanded).toContain('review-notes.txt');
      expect(html).toContain('Terminal input');
      expect(html).toContain('Unmarked input');
      expect(html).not.toContain('mar_session_origin');
      expect(html).not.toContain('mar_steer');
      expect(html).not.toContain('channel-origin');
      const terminalHeading = Array.from(
        html.matchAll(new RegExp('<strong([^>]*)>([^<]*)</strong>', 'gu'))
      ).find(
        (heading) =>
          heading[2] === i18n.global.t('generated.conversationPresentation.messageFromMarctl')
      );
      expect(terminalHeading).toBeDefined();
      expect(terminalHeading?.[1]).not.toContain('title=');
    }
  );
  it.each(['parent', 'child', 'descendant', 'other'] as const)(
    'renders the saved %s Session relationship',
    async (relation) => {
      const origin = serializeComposerTag('mar_session_origin', {
        sessionId: 'source',
        name: 'Source',
        relation
      });
      const html = await render(ConversationUserMessage, {
        payload: { text: `${origin}\nHello` },
        images: [],
        copied: false,
        canRewind: false,
        canRollback: false,
        loading: false
      });
      expect(html).toContain(
        i18n.global.t(
          {
            parent: 'generated.conversationPresentation.messageFromParentSession',
            child: 'generated.conversationPresentation.messageFromChildSession',
            descendant: 'generated.conversationPresentation.messageFromDescendantSession',
            other: 'generated.conversationPresentation.messageFromOtherSession'
          }[relation],
          { name: 'Source' }
        )
      );
      expect(html).not.toContain('mar_session_origin');
    }
  );
  it('uses the sharer name for original messages in a shared conversation', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      sharerName: 'Owner',
      turns: [
        conversationTurn([
          conversationItem('owner-message', 'user_message', { text: 'Original input' })
        ])
      ]
    });
    expect(html).toMatch(new RegExp('<strong[^>]*>Owner</strong>'));
    expect(html).not.toContain('channel-origin');
  });
  it('renders same-agent operations as one lazy group without implying task completion', async () => {
    const control = (id: string, operation: string, status = 'COMPLETED') => ({
      ...conversationItem(
        id,
        'tool_call',
        {
          subagentId: 'child',
          subagentOperation: operation,
          title: 'Review integration',
          toolName: `control-${id}`,
          inputSummary: id
        },
        status
      ),
      processGroup: { id: 'process-child', ...(id === 'start' ? { isStart: true as const } : {}) }
    });
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          control('start', 'START', 'IN_PROGRESS'),
          control('failed', 'STATUS', 'FAILED'),
          control('message', 'MESSAGE')
        ])
      ],
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }]
    });
    expect(html.match(/class="[^"]*subagent-group/gu)).toHaveLength(1);
    expect(html.match(/Review integration/gu)).toHaveLength(1);
    expect(html).toContain('send Review integration');
    expect(html).not.toContain(i18n.global.t('presentation.agentCollaborationCount', { count: 1 }));
    expect(html).toContain(i18n.global.t('presentation.agentCollaborationCount', { count: 3 }));
    for (const status of ['running', 'failed', 'completed'])
      expect(html).not.toContain(i18n.global.t(`toolPresentation.status.${status}`));
    expect(html).not.toContain('conversation-tool-detail');
    const separate = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [
        conversationTurn([control('start', 'START', 'IN_PROGRESS')], { id: 'segment-1' }),
        conversationTurn(
          [{ ...control('message', 'MESSAGE'), processGroup: { id: 'other-process' } }],
          { id: 'segment-2' }
        )
      ]
    });
    expect(separate.match(/class="[^"]*subagent-group/gu)).toHaveLength(2);
  });
  it('resolves required conversation control messages', () => {
    const components = [
      {
        name: 'ConversationHeader.vue',
        requiredKeys: ['generated.conversationHeader.openSessionList']
      },
      {
        name: 'ConversationScroll.vue',
        requiredKeys: ['generated.conversationScroll.loadEarlierMessages']
      },
      {
        name: 'ConversationTimeline.vue',
        requiredKeys: ['generated.conversationTimeline.copiedMessage']
      },
      { name: 'ConversationWorkProcess.vue', requiredKeys: ['conversationProcess.partial'] },
      {
        name: 'ImagePreviewDialogs.vue',
        requiredKeys: ['generated.imagePreviewDialogs.imagePreview']
      }
    ] as const;
    for (const { name, requiredKeys } of components) {
      const source = readFileSync(
        new URL(`../../src/view/conversation/${name}`, import.meta.url),
        'utf8'
      );
      const keys = [
        ...source.matchAll(
          /'((?:generated|presentation|nodeMessages|conversationProcess|conversationActivity)\.[\w.-]+)'/gu
        )
      ].map((match) => match[1]!);
      for (const key of requiredKeys) expect(keys, `${name}: ${key}`).toContain(key);
      for (const key of keys) {
        expect(i18n.global.te(key, locale), `${locale}: ${key}`).toBe(true);
      }
    }
  });
  it('keeps plan, generated-image text and fallback content in the shared detail surface', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('plan', 'plan', {
            explanation: 'Preserve the plan explanation',
            steps: [{ text: 'Preserve the plan step', status: 'PENDING' }]
          }),
          conversationItem('generated', 'tool_call', {
            toolCategory: 'IMAGE_GENERATION',
            toolName: 'generate',
            inputSummary: 'Preserve the image prompt'
          }),
          conversationItem('fallback', 'turn_summary', {
            text: 'Fallback heading',
            reason: 'Preserve the fallback detail'
          })
        ])
      ]
    });
    expect(html.match(/\bconversation-content-detail\b/gu)).toHaveLength(3);
    for (const text of [
      'Preserve the plan explanation',
      'Preserve the plan step',
      'Preserve the image prompt',
      'Preserve the fallback detail'
    ])
      expect(html).toContain(text);
    expect(html).toContain('plan-step-list');
  });
  it('keeps compacted-context heading details as muted as collapsible summaries', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([conversationItem('compaction-1', 'context_compaction', {}, 'COMPLETED')])
      ]
    });
    expect(html).toMatch(
      /class="conversation-item-heading"[^>]*><svg[^>]*data-mar-icon="collection"[^>]*>[\s\S]*?<\/svg><strong[^>]*>[^<]+<\/strong><span[^>]*>/u
    );
  });
  it('renders only blocking and installed Compact markers without exposing the candidate', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn(
          [
            conversationItem(
              'compact-background',
              'context_compaction',
              { phase: 'STARTED', summary: null, mode: 'BACKGROUND', stage: 'GENERATING' },
              'IN_PROGRESS'
            ),
            conversationItem(
              'compact-ready',
              'context_compaction',
              {
                phase: 'STARTED',
                summary: 'private handoff summary',
                mode: 'BACKGROUND',
                stage: 'READY'
              },
              'IN_PROGRESS'
            ),
            conversationItem(
              'compact-waiting',
              'context_compaction',
              { phase: 'STARTED', summary: null, mode: 'BLOCKING', stage: 'WAITING' },
              'IN_PROGRESS'
            ),
            conversationItem(
              'compact-completed',
              'context_compaction',
              { phase: 'COMPLETED', summary: null, mode: 'BACKGROUND', retainedContext: true },
              'COMPLETED'
            )
          ],
          { status: 'RUNNING' }
        )
      ]
    });
    expect(html).not.toContain('compact-background');
    expect(html).not.toContain('compact-ready');
    expect(html).toContain(
      i18n.global.t('generated.conversationPresentation.contextCompactionRunning')
    );
    expect(html).toContain(i18n.global.t('generated.conversationPresentation.contextCompacted'));
    expect(html).not.toContain('private handoff summary');
  });
  it('renders a draft header with the selected runner and one shared mobile Aside entry', async () => {
    const draft: Session = {
      id: 'draft:session-1',
      workspaceId: 'workspace-1',
      runner: 'mar-agent'
    };
    const html = await render(ConversationHeader, {
      session: draft,
      runner: 'codex',
      filesReady: true,
      terminalReady: true,
      contentSearchReady: false,
      runnerIcon: (runner: string) => `/icons/${runner}.svg`,
      sessionTitle: () => 'must not render for draft'
    });

    expect(html).toContain('conversation-header-draft');
    expect(html).toContain('data-runner="mar-agent"');
    expect(html).toContain(i18n.global.t('generated.conversationHeader.newSession'));
    expect(html).toContain(i18n.global.t('generated.conversationHeader.openSessionList'));
    expect(html).toContain('data-mar-icon="queue"');
    expect(html).toContain('data-mar-icon="panel-right"');
    expect(html).toContain(i18n.global.t('generated.conversationHeader.openAside'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openFiles'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openTerminal'));
    expect(html).not.toContain('must not render for draft');
    expect(html).not.toContain('conversation-title-button');
  });
  it('renders a native session title and only the capability buttons supplied by its host', async () => {
    const session: Session = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'native-session-1'
    };
    const html = await render(ConversationHeader, {
      session,
      runner: 'mar-agent',
      filesReady: false,
      terminalReady: false,
      contentSearchReady: true,
      runnerIcon: (runner: string) => `/icons/${runner}.svg`,
      sessionTitle: () => 'Original session title'
    });

    expect(html).toContain('Original session title');
    expect(html).not.toMatch(/>session-1</u);
    expect(html).not.toContain('mar-session-activity');
    expect(html).toContain('conversation-title-button');
    expect(html).toContain('data-mar-icon="chevron-down"');
    expect(html).toContain(i18n.global.t('generated.conversationHeader.openSessionList'));
    expect(html).toContain('data-mar-icon="queue"');
    expect(html).not.toContain('data-mar-icon="panel-right');
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.files'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.terminal'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openAside'));
  });
  it('renders current history search as an action, not an Aside disclosure', async () => {
    const html = await render(ConversationHeader, {
      session: undefined,
      runner: 'mar-agent',
      filesReady: true,
      terminalReady: false,
      asideControls: 'main-aside',
      asideExpanded: true,
      currentHistorySearchReady: true,
      contentSearchReady: false,
      runnerIcon: () => '/icon.svg',
      sessionTitle: () => 'Session'
    });
    const name = i18n.global.t('generated.conversationHeader.findInSession');
    const button = html
      .match(/<button\b[^>]*>/gu)
      ?.find((tag) => tag.includes(`aria-label="${name}"`));
    expect(button).toBeDefined();
    expect(button).not.toMatch(/aria-(?:controls|expanded|pressed)=/u);
  });
  it.each([
    { filesReady: true, terminalReady: false },
    { filesReady: false, terminalReady: true }
  ])('keeps the shared mobile entry with either tool capability (%j)', async (capabilities) => {
    const html = await render(ConversationHeader, {
      session: undefined,
      runner: 'mar-agent',
      ...capabilities,
      contentSearchReady: false,
      runnerIcon: () => '/icon.svg',
      sessionTitle: () => 'Session'
    });
    expect(html).toContain(i18n.global.t('generated.conversationHeader.openAside'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openFiles'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openTerminal'));
  });
  it('keeps the mobile entry for existing Aside content without file or terminal capability', async () => {
    const html = await render(ConversationHeader, {
      session: undefined,
      runner: 'mar-agent',
      filesReady: false,
      terminalReady: false,
      asideReady: true,
      contentSearchReady: false,
      runnerIcon: () => '/icon.svg',
      sessionTitle: () => 'Session'
    });
    expect(html).toContain(i18n.global.t('generated.conversationHeader.openAside'));
    expect(html).toContain('data-mar-icon="panel-right"');
  });
  it('omits workspace navigation from the Aside header while keeping session actions', async () => {
    const html = await render(
      ConversationHeader,
      {
        pane: 'aside',
        session: {
          id: 'aside-session',
          workspaceId: 'workspace-1',
          runner: 'mar-agent',
          externalSessionId: 'native-aside-session'
        },
        runner: 'mar-agent',
        filesReady: true,
        terminalReady: true,
        asideReady: true,
        contentSearchReady: true,
        runnerIcon: () => '/icon.svg',
        sessionTitle: () => 'Aside session'
      },
      {
        collaboration: () =>
          h(WorkspaceCollaborationButton, {
            sessionId: 'aside-session',
            status: 'idle',
            open: false
          })
      }
    );
    expect(html).toContain('Aside session');
    expect(html).toContain('conversation-title-button');
    expect(html).toContain(`aria-label="${i18n.global.t('collaboration.entry')}"`);
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openSessionList'));
    expect(html).not.toContain(i18n.global.t('generated.conversationHeader.openAside'));
  });
  it.each(['ready', 'failed'] as const)(
    'keeps a localized label and tooltip on the collaboration icon (%s)',
    async (status) => {
      const tooltipValues: unknown[] = [];
      const html = await render(
        WorkspaceCollaborationButton,
        {
          sessionId: 'session-1',
          open: false,
          status,
          summary: {
            anchorSessionId: 'session-1',
            descendantCount: 2,
            activeCount: 1,
            runningCount: 1,
            sleepingCount: 0,
            hasActiveDescendants: true,
            hasRunningCollaborators: true
          }
        },
        undefined,
        tooltipValues
      );
      expect(tooltipValues).toEqual([i18n.global.t('collaboration.entry')]);
      expect(html).toContain(`aria-label="${i18n.global.t('collaboration.entry')}"`);
      expect(html).toContain('aria-description=');
    }
  );
  it('offers the collaboration shortcut for root and child sessions, but not drafts', async () => {
    const session: Session = {
      id: 'child',
      workspaceId: 'workspace-1',
      runner: 'mar-agent',
      externalSessionId: 'child'
    };
    const props = {
      runner: 'mar-agent',
      filesReady: false,
      terminalReady: false,
      contentSearchReady: false,
      runnerIcon: () => '/icon.svg',
      sessionTitle: () => 'Title'
    };
    const slots = {
      collaboration: () =>
        h(WorkspaceCollaborationButton, {
          sessionId: 'child',
          open: false,
          status: 'idle'
        })
    };
    const child = await render(
      ConversationHeader,
      {
        ...props,
        session: { ...session, sessionGroup: 'CHILD' }
      },
      slots
    );
    const root = await render(
      ConversationHeader,
      {
        ...props,
        session: { ...session, sessionGroup: 'MAIN' }
      },
      slots
    );
    expect(child).toContain(`aria-label="${i18n.global.t('collaboration.entry')}"`);
    expect(child).toContain('data-mar-icon="collaboration-network"');
    expect(root).toContain('data-mar-icon="collaboration-network"');
    expect(root).toContain(`aria-label="${i18n.global.t('collaboration.entry')}"`);
    const draft = await render(ConversationHeader, { ...props, session: undefined }, slots);
    expect(draft).not.toContain('data-mar-icon="collaboration-network"');
  });
});
