import { readFileSync } from 'node:fs';
import {
  createRenderer,
  createSSRApp,
  h,
  nextTick,
  shallowRef,
  ssrContextKey,
  type Component
} from 'vue';
import { renderToString } from 'vue/server-renderer';
import { serializeComposerTag } from '@myagentroam/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { createConversationScrollService } from '../../src/service/conversation-scroll-service.js';
import type { ConversationItem, ConversationTurn, Session } from '../../src/model/workbench.js';
import ConversationHeader from '../../src/view/conversation/ConversationHeader.vue';
import WorkspaceCollaborationButton from '../../src/view/workspace/WorkspaceCollaborationButton.vue';
import ConversationScroll from '../../src/view/conversation/ConversationScroll.vue';
import ConversationTimeline from '../../src/view/conversation/ConversationTimeline.vue';
import ConversationUserMessage from '../../src/view/conversation/ConversationUserMessage.vue';
import ConversationToolDetail from '../../src/view/conversation/tool-detail/ConversationToolDetail.vue';
import ConversationWorkProcess from '../../src/view/conversation/ConversationWorkProcess.vue';
import ConversationRecordIcon from '../../src/view/conversation/ConversationRecordIcon.vue';
import MarIcon from '../../../mar-ui/icons/MarIcon.vue';
import SessionPerformanceInfo from '../../src/view/conversation/SessionPerformanceInfo.vue';
import ImagePreviewDialogs from '../../src/view/conversation/ImagePreviewDialogs.vue';
import MessageAttachmentFiles from '../../src/view/composer/MessageAttachmentFiles.vue';
import { conversationWorkProcessBlocks } from '../../src/util/conversation-work-process.js';
import { conversationItemLabel } from '../../src/util/conversation-presentation.js';
import { conversationUiEnUS, conversationUiZhCN } from '../../src/i18n/conversation-ui.js';

// Node SSR cannot execute DOMPurify; this isolates Timeline branching from Markdown rendering.
vi.mock('../../src/view/conversation/AgentMarkdown.vue', () => ({
  default: {
    name: 'AgentMarkdownStub',
    props: {
      content: { type: String, required: true },
      cacheIdentity: String,
      previewFences: Boolean,
      streamingFences: Boolean
    },
    template:
      '<div class="agent-markdown-stub" :data-cache-identity="cacheIdentity && JSON.parse(cacheIdentity).join(\':\')" :data-preview-fences="previewFences" :data-streaming-fences="streamingFences">{{ content }}</div>'
  }
}));

// Dialog tests verify preview inputs; loading and decoding have dedicated component/browser tests.
vi.mock('../../src/view/workspace/DecodedPreviewImage.vue', () => ({
  default: {
    name: 'DecodedPreviewImageStub',
    props: ['source', 'name', 'original'],
    template:
      '<div class="decoded-preview-image-stub" :data-source="source" :data-name="name" :data-original="original"></div>'
  }
}));

vi.mock('@myagentroam/mar-ui/dialog', async () => {
  const { defineComponent, h } = await import('vue');
  return {
    MarDialog: defineComponent({
      props: { modelValue: Boolean, title: String },
      setup:
        (props, { slots }) =>
        () =>
          props.modelValue
            ? h('section', { 'data-dialog-title': props.title ?? '' }, slots.default?.())
            : null
    })
  };
});

const originalLocale = localePreferenceService().locale.value;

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

// The custom host renderer has no CSS engine; browser tests cover transition timing.
vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>();
  return { ...vue, Transition: vue.BaseTransition };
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

async function render(
  component: Component,
  props: Record<string, unknown>,
  slots?: Record<string, () => ReturnType<typeof h>>,
  tooltipValues?: unknown[]
): Promise<string> {
  const app = createSSRApp({ render: () => h(component, props, slots) });
  app.use(i18n);
  app.directive('tooltip', {
    getSSRProps: (binding) => {
      tooltipValues?.push(binding.value);
      return {};
    }
  });
  return renderToString(app);
}

function conversationItem(
  id: string,
  kind: string,
  payload: unknown,
  status = 'COMPLETED'
): ConversationItem {
  const itemPayload =
    kind === 'reasoning' &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload)
      ? { representation: 'unspecified', ...payload }
      : payload;
  return { id, kind, payload: itemPayload, status };
}

function conversationTurn(
  items: readonly ConversationItem[],
  overrides: Partial<ConversationTurn> = {}
): ConversationTurn {
  return {
    id: 'turn-1',
    sessionId: 'session-1',
    runId: 'run-1',
    status: 'SUCCEEDED',
    items,
    ...overrides
  };
}

const timelineProps = {
  captureRenderAnchor: createConversationScrollService().captureRenderAnchor,
  turns: [] as readonly ConversationTurn[],
  workspaceRoot: undefined,
  loading: false,
  initializing: false,
  initialRenderVersion: 0,
  imageAttachments: () => [],
  userInputQuestions: () => [],
  userInputAnswer: () => '',
  userInputSubmitted: () => false,
  planContinuation: undefined,
  nodeReady: false,
  rewindEnabled: false,
  rollbackEnabled: false
};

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

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('document', {
    documentElement: {
      lang: '',
      classList: { add: vi.fn(), remove: vi.fn() },
      style: { removeProperty: vi.fn(), setProperty: vi.fn() },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn()
    }
  });
});

afterEach(() => {
  localePreferenceService().setLocale(originalLocale);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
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

  it('provides one shared public-record copy button inside task-list details', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('copy-tasks', 'todo_list', {
            items: [{ text: 'Keep **task Markdown**', status: 'IN_PROGRESS' }]
          })
        ])
      ]
    });
    expect(html.match(/class="tool-detail-copy\b/gu)).toHaveLength(1);
    expect(html.match(/class="mar-conversation-list-bullet"/gu)).toHaveLength(1);
    expect(html).toContain(locale === 'en-US' ? 'Copy public record' : '复制公开记录');
    expect(html).toContain('Keep **task Markdown**');
    expect(html).not.toContain('detail-preview');
  });

  it('keeps one task-list icon when there are no tasks to expand', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([conversationItem('empty-tasks', 'todo_list', { items: [] })])]
    });
    expect(html.match(/data-mar-icon="task-list"/gu)).toHaveLength(1);
    expect(html).not.toContain('mar-conversation-list-bullet');
    expect(html).not.toContain('data-mar-icon="chevron-right"');
    expect(html).not.toContain('task-list-items');
    expect(html).not.toContain('tool-detail-copy');
  });

  it('keeps task, plan, generated-image text and fallback content in the shared detail surface', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('tasks', 'todo_list', {
            items: [{ text: 'Preserve **task Markdown**', status: 'IN_PROGRESS' }]
          }),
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
    expect(html.match(/\bconversation-content-detail\b/gu)).toHaveLength(4);
    expect(html).toMatch(/<details\b[^>]*class="task-list"[^>]*open/u);
    expect(html).toMatch(
      /<summary\b[^>]*class="[^"]*\btask-list-heading\b[^>]*>[\s\S]*?data-mar-icon="chevron-right"[\s\S]*?class="[^"]*\bconversation-record-icon\b[^>]*data-mar-icon="task-list"[\s\S]*?<strong\b/u
    );
    for (const text of [
      'Preserve **task Markdown**',
      'Preserve the plan explanation',
      'Preserve the plan step',
      'Preserve the image prompt',
      'Preserve the fallback detail'
    ])
      expect(html).toContain(text);
    expect(html).toContain('task-list-status--in-progress');
    expect(html).toContain('plan-step-list');
  });

  it('keeps compacted-context and task-list heading details as muted as collapsible summaries', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('compaction-1', 'context_compaction', {}, 'COMPLETED'),
          conversationItem('task-list-1', 'todo_list', {
            items: [{ text: 'Check the result', status: 'PENDING' }]
          })
        ])
      ]
    });
    expect(html).toMatch(
      /class="conversation-item-heading"[^>]*><svg[^>]*data-mar-icon="collection"[^>]*>[\s\S]*?<\/svg><strong[^>]*>[^<]+<\/strong><span[^>]*>/u
    );
    expect(html).toMatch(/<summary\b[^>]*class="[^"]*\btask-list-heading\b[^"]*"/u);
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

  it('omits duplicate header activity indicators for active and idle sessions', async () => {
    const session: Session = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'native-session-1'
    };
    const props = {
      session,
      runner: 'mar-agent',
      filesReady: false,
      terminalReady: false,
      contentSearchReady: false,
      runnerIcon: (runner: string) => `/icons/${runner}.svg`,
      sessionTitle: () => 'Session title'
    };

    const managed = await render(ConversationHeader, {
      ...props,
      session: { ...session, activity: 'RUNNING' }
    });
    const idle = await render(ConversationHeader, {
      ...props,
      session: { ...session, activity: 'IDLE' }
    });

    expect(managed).toContain('Session title');
    expect(managed).toContain('conversation-title-button');
    expect(managed).not.toContain('mar-session-activity');
    expect(idle).not.toContain('mar-session-activity');
  });

  it.each(['workspace', 'conversation'] as const)(
    'shows the %s welcome only for a ready empty conversation',
    async (emptyPrompt) => {
      const props = {
        emptyPrompt,
        hasOlder: false,
        loadingInitial: false,
        initialLoadFailed: false,
        loadingOlder: false,
        hasTurns: false,
        following: true
      };
      for (const locale of ['en-US', 'zh-CN'] as const) {
        localePreferenceService().setLocale(locale);
        const { title, description } = (
          locale === 'en-US' ? conversationUiEnUS : conversationUiZhCN
        ).conversationEmpty[emptyPrompt];
        const html = await render(ConversationScroll, props);
        expect(html).toContain(title);
        expect(html).toContain(description);
        for (const state of [
          { hasTurns: true },
          { hasOlder: true },
          { loadingInitial: true },
          { initialLoadFailed: true },
          { loadingOlder: true },
          { olderError: 'Earlier messages could not be loaded' },
          { emptyPrompt: undefined }
        ]) {
          const hidden = await render(ConversationScroll, { ...props, ...state });
          expect(hidden).not.toContain(title);
          expect(hidden).not.toContain(description);
        }
      }
    }
  );

  it('shows the pruned-history status only when the projected page is the actual history top', async () => {
    const props = {
      historyPruned: true,
      hasOlder: false,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: false
    };
    const notice =
      locale === 'zh-CN'
        ? '较早的对话历史已裁剪，以减少存储占用。'
        : 'Older conversation history was pruned to reduce storage.';
    const top = await render(ConversationScroll, props);
    expect(top).toContain(notice);
    expect(top).toContain('role="status"');
    const middlePage = await render(ConversationScroll, { ...props, hasOlder: true });
    expect(middlePage).not.toContain(notice);
    const olderHistorySurface = await render(ConversationScroll, {
      ...props,
      readingHistory: true
    });
    expect(olderHistorySurface).not.toContain(notice);
  });

  it('renders initial history loading and retry states without exposing older-history controls', async () => {
    const loading = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: true,
      initialLoadFailed: true,
      loadingOlder: false,
      hasTurns: true,
      following: true
    });
    const diagnostics = 'SESSION_HISTORY_INITIAL_FAILED\nRequest ID: history-request-1';
    const tooltipValues: unknown[] = [];
    const failed = await render(
      ConversationScroll,
      {
        hasOlder: true,
        loadingInitial: false,
        initialLoadFailed: true,
        initialError: diagnostics,
        loadingOlder: false,
        hasTurns: true,
        following: true
      },
      undefined,
      tooltipValues
    );

    expect(loading).toContain(
      i18n.global.t('generated.conversationScroll.loadingConversationHistory')
    );
    expect(loading).toContain('mar-read-loading-indicator');
    expect(loading).not.toContain(
      i18n.global.t('generated.conversationScroll.loadEarlierMessages')
    );
    expect(loading).not.toContain(i18n.global.t('common.loadFailedRetry'));
    expect(failed).toContain(i18n.global.t('common.loadFailedRetry'));
    expect(failed).toContain(`aria-description="${diagnostics}"`);
    expect(tooltipValues).toContain(diagnostics);
    expect(failed).not.toContain(i18n.global.t('generated.conversationScroll.loadEarlierMessages'));
  });

  it('renders earlier-history loading before the client measures the scroll range', async () => {
    const loadingOlder = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: true,
      hasTurns: true,
      following: false
    });
    const following = await render(ConversationScroll, {
      hasOlder: false,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: true
    });

    expect(loadingOlder).toContain(
      i18n.global.t('generated.conversationScroll.loadingEarlierMessages')
    );
    expect(loadingOlder).toContain('mar-busy-indicator');
    expect(loadingOlder).toContain('mar-read-loading-indicator');
    expect(loadingOlder).not.toContain('data-mar-icon="loading-action"');
    expect(loadingOlder).not.toMatch(
      /<button(?=[^>]*class="[^"]*\bconversation-load-older\b)[^>]*>/u
    );
    expect(loadingOlder).not.toContain(i18n.global.t('generated.conversationScroll.jumpToLatest'));
    expect(following).not.toContain(i18n.global.t('generated.conversationScroll.jumpToLatest'));
    expect(following).not.toContain(i18n.global.t('conversationActivity.historyStart'));
  });

  it('renders older-page retry inline without confusing it with initial loading', async () => {
    const html = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: false,
      olderError: 'PAGE_FAILED <details>'
    });
    expect(html).toContain('aria-description="PAGE_FAILED &lt;details&gt;"');
    expect(html).not.toContain('<details>');
    expect(html).toContain(i18n.global.t('common.loadFailedRetry'));
    expect(html).not.toContain(
      i18n.global.t('generated.conversationScroll.reloadConversationHistory')
    );
    expect(html).not.toContain(i18n.global.t('conversationActivity.historyStart'));
  });

  it('keeps the idle history trigger silent without a load button or beginning notice', async () => {
    const html = await render(ConversationScroll, {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true,
      following: true
    });
    expect(html).toContain('conversation-history-control');
    expect(html).not.toContain(i18n.global.t('generated.conversationScroll.loadEarlierMessages'));
    expect(html).not.toContain(i18n.global.t('common.loadFailedRetry'));
    expect(html).not.toContain(i18n.global.t('conversationActivity.historyStart'));
    expect(html).not.toContain('mar-busy-indicator');
  });

  it('renders the same completed round duration with and without runtime Run metadata', async () => {
    const turns = ['first', 'last'].map((id, index) =>
      conversationTurn(
        [
          {
            ...conversationItem(id, index === 0 ? 'user_message' : 'assistant_message', {
              text: id
            }),
            startedAt: index === 0 ? 1000 : 20000
          }
        ],
        {
          id,
          turnId: 'round',
          segmentIndex: index,
          runId: 'run',
          status: 'SUCCEEDED',
          completedAt: index === 0 ? 5000 : 21000
        }
      )
    );
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns,
      runs: [{ id: 'run', status: 'SUCCEEDED', startedAt: 2_000, completedAt: 22_000 }]
    });
    // Neither a message nor the round footer needs a collapsible process subtree.
    expect(html).not.toContain('process-body');
    expect(html).toContain('data-entry-key="session-1:first"');
    expect(html).toContain('data-entry-key="session-1:last"');
    expect(html.match(/class="conversation-run-duration"/gu)).toHaveLength(1);
    expect(html).toContain(i18n.global.t('conversationActivity.total', { value: '20s' }));
    const historical = await render(ConversationTimeline, {
      ...timelineProps,
      turns: turns.map((turn) => ({ ...turn, runId: null }))
    });
    expect(historical.match(/class="conversation-run-duration"/gu)).toHaveLength(1);
    expect(historical).toContain(i18n.global.t('conversationActivity.total', { value: '20s' }));
  });

  it('renders a completed historical round once without runtime Run metadata', async () => {
    const turns = [
      conversationTurn(
        [
          {
            ...conversationItem('input', 'user_message', { text: 'Start' }),
            startedAt: 1000
          }
        ],
        {
          id: 'first',
          turnId: 'original',
          segmentIndex: 0,
          runId: null,
          status: 'SUCCEEDED',
          completedAt: 5000
        }
      ),
      conversationTurn([conversationItem('answer', 'assistant_message', { text: 'Done' })], {
        id: 'last',
        turnId: 'original',
        segmentIndex: 1,
        runId: null,
        status: 'SUCCEEDED',
        completedAt: 21000
      })
    ];
    const html = await render(ConversationTimeline, { ...timelineProps, turns, runs: [] });
    expect(html.match(/class="conversation-run-duration"/gu)).toHaveLength(1);
    expect(html).toContain(i18n.global.t('conversationActivity.total', { value: '20s' }));
    const branch = await render(ConversationTimeline, {
      ...timelineProps,
      hosted: true,
      turns: turns.map((turn) =>
        turn.id === 'last'
          ? { ...turn, items: [...turn.items, conversationItem('fork', 'fork_boundary', {})] }
          : turn
      ),
      runs: []
    });
    expect(branch.match(/class="conversation-(?:run-duration|fork-marker)"/gu)).toEqual([
      'class="conversation-run-duration"',
      'class="conversation-fork-marker"'
    ]);
    const partial = await render(ConversationTimeline, {
      ...timelineProps,
      turns: turns.slice(1),
      runs: []
    });
    expect(partial).not.toContain('class="conversation-run-duration"');
  });

  it('uses a retry link only for a failed page with earlier history and displayed turns', async () => {
    const props = {
      hasOlder: true,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      olderError: 'PAGE_FAILED',
      hasTurns: true,
      following: true
    };
    const html = await render(ConversationScroll, props);
    expect(html).toMatch(
      /<button(?=[^>]*class="[^"]*\bmar-ui-button\b)(?=[^>]*class="[^"]*\bmar-ui-button--inline\b)(?=[^>]*class="[^"]*\bconversation-load-older\b)[^>]*>/u
    );
    for (const state of [{ hasOlder: false }, { hasTurns: false }]) {
      const hidden = await render(ConversationScroll, { ...props, ...state });
      expect(hidden).not.toContain(i18n.global.t('common.loadFailedRetry'));
    }
  });

  it('does not reserve room around the session status before measuring the scroll range', async () => {
    const props = {
      hasOlder: false,
      loadingInitial: false,
      initialLoadFailed: false,
      loadingOlder: false,
      hasTurns: true
    };
    const statusSlot = { status: () => h('span', 'status') };
    const reading = await render(ConversationScroll, { ...props, following: false }, statusSlot);
    expect(reading).toContain('class="conversation-status"');
    expect(reading).not.toContain('conversation-status has-latest');
  });

  it('renders an error card with the Node error code, HTTP status and safe message', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem(
            'error-1',
            'error',
            {
              code: 'RUNNER_FAILED',
              httpStatus: 502,
              message: 'The upstream runner rejected the request.'
            },
            'FAILED'
          )
        ])
      ]
    });

    expect(html).toContain(i18n.global.t('generated.conversationPresentation.error'));
    expect(html).toContain(
      i18n.global.t('generated.conversationPresentation.httpStatus', { value0: 502 })
    );
    expect(html).toContain('RUNNER_FAILED');
    expect(html).toContain('The upstream runner rejected the request.');
  });

  it('shows plain-text ChatGPT usage guidance only for the precise limit code', async () => {
    for (const code of [
      'subscription_sharing_usage_limit_exceeded',
      'rate_limit_error',
      'subscription_sharing_user_not_eligible',
      ''
    ]) {
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        turns: [
          conversationTurn([
            conversationItem(
              'usage-error',
              'error',
              {
                code,
                httpStatus: 429,
                message: 'subscription_sharing_usage_limit_exceeded: upstream diagnostic'
              },
              'FAILED'
            )
          ])
        ]
      });
      expect(html).toContain('upstream diagnostic');
      expect(html).not.toContain('href="https://chatgpt.com/settings/usage"');
      expect(html).not.toContain('mar-ui-button--primary');
      if (code === 'subscription_sharing_usage_limit_exceeded') {
        expect(html).toContain('https://chatgpt.com/settings/usage');
        expect(html).toContain(
          locale === 'zh-CN' ? '请打开' : 'Open https://chatgpt.com/settings/usage'
        );
        expect(html).toContain(code);
      } else {
        expect(html).not.toContain('https://chatgpt.com/settings/usage');
      }
    }
  });

  it('keeps message identity and copy controls without default role headings', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('user-1', 'user_message', { text: 'User text' }),
          conversationItem('assistant-1', 'assistant_message', { text: 'Assistant text' })
        ])
      ]
    });

    expect(
      html.match(/class="conversation-message-action mar-icon-button mar-icon-action\b/gu)
    ).toHaveLength(2);
    expect(html).not.toContain('class="conversation-item-heading"');
    expect(html).toContain('User text');
    expect(html).toContain('Assistant text');
    for (const kind of ['user_message', 'assistant_message'])
      expect(html).toContain(
        `aria-label="${i18n.global.t('generated.conversationTimeline.copyMessage', { value0: conversationItemLabel(kind) })}"`
      );
  });

  it('passes the reply streaming state only on preview-enabled assistant messages', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('finished', 'assistant_message', { text: 'Finished reply' }),
          conversationItem(
            'streaming',
            'assistant_message',
            { text: 'Streaming reply' },
            'IN_PROGRESS'
          )
        ])
      ]
    });

    expect(html).toMatch(
      /data-preview-fences="true" data-streaming-fences="false"[^>]*>Finished reply/u
    );
    expect(html).toMatch(
      /data-preview-fences="true" data-streaming-fences="true"[^>]*>Streaming reply/u
    );
  });

  it('removes legacy performance from assistant cards and exposes independent session metrics', async () => {
    const messages = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('assistant', 'assistant_message', {
            text: 'Assistant text',
            performance: { latencyMs: 420, tokensPerSecond: 42 }
          })
        ])
      ]
    });
    expect(messages).not.toContain('conversation-message-performance');
    expect(messages).not.toContain('420 ms');
    expect(messages).not.toContain('42.0 token/s');
    const info = await render(SessionPerformanceInfo, {
      performance: { runId: 'run', latencyMs: 420, tokensPerSecond: 42 }
    });
    expect(info).toContain('session-performance-info');
    expect(info).toContain('mar-icon-button mar-icon-action');
    expect(info).toContain('420 ms');
    expect(info).toContain('TPS: 42.0');
    expect(info).toContain(
      i18n.global.t('generated.conversationTimeline.providerOutputTps', { value: '42.0' })
    );
    expect(info).not.toContain('Output tokens');
    for (const performance of [
      { runId: 'run', latencyMs: 0 },
      { runId: 'run', tokensPerSecond: 0 }
    ])
      expect(await render(SessionPerformanceInfo, { performance })).toContain(
        'session-performance-info'
      );
    expect(await render(SessionPerformanceInfo, { performance: undefined })).not.toContain(
      'session-performance-info'
    );
  });

  it('shows live session metrics on the last matching process and retains them at completion', async () => {
    const item = {
      ...conversationItem('tool', 'tool_call', { toolName: 'Read' }, 'IN_PROGRESS'),
      processGroup: { id: 'active-process', isStart: true as const }
    };
    const props = {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn([item], { status: 'RUNNING' })]
    };
    const initial = await render(ConversationTimeline, {
      ...props,
      performance: { runId: 'run-1', latencyMs: 420 }
    });
    expect(initial).toContain('420 ms');
    expect(initial).not.toContain('token/s');
    const updated = await render(ConversationTimeline, {
      ...props,
      performance: { runId: 'run-1', latencyMs: 900, tokensPerSecond: 0 }
    });
    expect(updated).toContain('900 ms');
    expect(updated).toContain('TPS: 0.0');
    expect(updated).not.toContain('420 ms');
    expect(updated.match(/class="session-performance-info /g)).toHaveLength(1);
    const completed = await render(ConversationTimeline, {
      ...props,
      performance: { runId: 'run-1', latencyMs: 420 },
      runs: [{ id: 'run-1', status: 'SUCCEEDED' }],
      turns: [conversationTurn([{ ...item, status: 'COMPLETED' }])]
    });
    expect(completed).toContain('420 ms');
    expect(completed).toContain('session-performance-info');
    for (const overrides of [
      { performance: { runId: 'other', latencyMs: 420 } },
      { performance: { runId: 'run-1', latencyMs: 420 }, synchronized: false }
    ]) {
      const html = await render(ConversationTimeline, { ...props, ...overrides });
      expect(html).not.toContain('420 ms');
    }
  });

  it('does not recompute hidden process metadata as cached history mounts in frames', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    class HostNode {
      constructor(readonly type: string) {}
      closest() {
        return null;
      }
    }
    const renderer = createRenderer<HostNode, HostNode>({
      patchProp() {},
      insert() {},
      remove() {},
      createElement: (type) => new HostNode(type),
      createText: () => new HostNode('#text'),
      createComment: () => new HostNode('#comment'),
      setText() {},
      setElementText() {},
      parentNode: () => null,
      nextSibling: () => null
    });
    let sectionReads = 0;
    const payload = {
      representation: 'summary',
      get sections() {
        sectionReads++;
        return [{ text: 'Earlier process summary' }];
      }
    };
    const hidden = {
      id: 'hidden-reasoning',
      kind: 'reasoning',
      status: 'COMPLETED',
      payload,
      processGroup: { id: 'process', isStart: true as const }
    };
    const items = [
      hidden,
      ...Array.from({ length: 20 }, (_, index) =>
        conversationItem(`message-${index}`, 'assistant_message', { text: 'x'.repeat(32 * 1024) })
      )
    ];
    const props = shallowRef({
      ...timelineProps,
      initializing: true,
      turns: [conversationTurn(items)]
    });
    const app = renderer.createApp({ render: () => h(ConversationTimeline, props.value) });
    app.use(i18n);
    app.provide(ssrContextKey, { modules: new Set<string>() });
    app.config.warnHandler = () => {};
    app.mount(new HostNode('container'));
    try {
      props.value = { ...props.value, initializing: false };
      await nextTick();
      expect(sectionReads).toBeGreaterThan(0);
      const initialReads = sectionReads;
      for (let batch = 0; batch < 3; batch++) {
        const [id, callback] = [...frames.entries()][0]!;
        frames.delete(id);
        await callback(0);
        await nextTick();
        expect(sectionReads).toBe(initialReads);
      }
      expect(frames.size).toBeGreaterThan(0);
      props.value = { ...props.value, turns: [conversationTurn([...items])] };
      await nextTick();
      expect(sectionReads).toBeGreaterThan(initialReads);
    } finally {
      app.unmount();
    }
  });

  it('cancels the previous workspace render batch before restoring a cached conversation', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    class HostNode {
      constructor(readonly type: string) {}
      closest() {
        return null;
      }
    }
    const renderer = createRenderer<HostNode, HostNode>({
      patchProp() {},
      insert() {},
      remove() {},
      createElement: (type) => new HostNode(type),
      createText: () => new HostNode('#text'),
      createComment: () => new HostNode('#comment'),
      setText() {},
      setElementText() {},
      parentNode: () => null,
      nextSibling: () => null
    });
    const turns = (sessionId: string) => [
      conversationTurn(
        Array.from({ length: 100 }, (_, index) =>
          conversationItem(`${sessionId}-${index}`, 'assistant_message', {
            text: 'x'.repeat(32 * 1024)
          })
        ),
        { id: sessionId, sessionId }
      )
    ];
    const props = shallowRef({ ...timelineProps, initializing: true, turns: turns('first') });
    let setupState: Record<string, unknown> | undefined;
    const app = renderer.createApp({
      render: () =>
        h(ConversationTimeline, {
          ...props.value,
          onVnodeMounted: (vnode) => {
            setupState = (vnode.component as unknown as { setupState: Record<string, unknown> })
              .setupState;
          }
        })
    });
    app.use(i18n);
    app.provide(ssrContextKey, { modules: new Set<string>() });
    app.config.warnHandler = () => {};
    app.mount(new HostNode('container'));
    try {
      expect(setupState?.['renderedItemCount']).toBe(1);
      props.value = { ...props.value, initializing: false };
      await nextTick();
      expect(frames.size).toBe(1);
      const [firstFrameId, firstFrame] = [...frames.entries()][0]!;
      frames.delete(firstFrameId);
      const rendering = firstFrame(0);
      // A live snapshot can arrive while the batch is waiting for Vue's DOM flush.
      props.value = { ...props.value, turns: turns('first') };
      await rendering;
      await nextTick();
      expect(setupState?.['renderedItemCount']).toBe(2);
      const staleFrame = [...frames.values()][0]!;
      props.value = { ...props.value, initializing: true, turns: turns('second') };
      await nextTick();
      expect(setupState?.['renderedItemCount']).toBe(1);
      // Even an already-dispatched callback must not expand the new workspace's window.
      await staleFrame(0);
      await nextTick();
      expect(setupState?.['renderedItemCount']).toBe(1);
      expect(frames.size).toBe(0);
      props.value = { ...props.value, initializing: false };
      await nextTick();
      for (let batch = 0; batch < 120 && frames.size > 0; batch += 1) {
        const [id, callback] = [...frames.entries()][0]!;
        frames.delete(id);
        await callback(0);
        await nextTick();
      }
      expect(setupState?.['renderedItemCount']).toBe(100);
      expect(frames.size).toBe(0);
    } finally {
      app.unmount();
    }
  });

  it('shows a check only after copying succeeds and resets it after 500ms', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1)
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    class HostNode {
      constructor(readonly type: string) {}
    }
    const renderer = createRenderer<HostNode, HostNode>({
      patchProp() {},
      insert() {},
      remove() {},
      createElement: (type) => new HostNode(type),
      createText: () => new HostNode('#text'),
      createComment: () => new HostNode('#comment'),
      setText() {},
      setElementText() {},
      parentNode: () => null,
      nextSibling: () => null
    });
    const item = conversationItem('user-1', 'user_message', {
      text: [
        serializeComposerTag('mar_session_origin', {
          sessionId: 'source-session',
          name: 'Reviewer',
          relation: 'other'
        }),
        serializeComposerTag('mar_steer', { message: 'Copied text' })
      ].join('\n')
    });
    let setupState: Record<string, unknown> | undefined;
    let copied: (() => void) | undefined;
    const app = renderer.createApp({
      render: () =>
        h(ConversationTimeline, {
          ...timelineProps,
          turns: [conversationTurn([item])],
          onCopy: (text: string, onSuccess: () => void) => {
            expect(text).toBe('Copied text');
            copied = onSuccess;
          },
          onVnodeMounted: (vnode) => {
            setupState = (
              vnode.component as unknown as { readonly setupState: Record<string, unknown> } | null
            )?.setupState;
          }
        })
    });
    app.use(i18n);
    app.provide(ssrContextKey, { modules: new Set<string>() });
    app.config.warnHandler = () => {};
    app.mount(new HostNode('container'));
    try {
      const copyItem = setupState?.['copyItem'] as (
        turn: ConversationTurn,
        item: ConversationItem
      ) => void;
      const copiedMessage = () => setupState?.['copiedMessage'];
      copyItem(conversationTurn([item]), item);
      expect(copiedMessage()).toBeUndefined();
      copied?.();
      await nextTick();
      expect(copiedMessage()).toBe('turn-1:user-1');
      vi.advanceTimersByTime(499);
      expect(copiedMessage()).toBe('turn-1:user-1');
      vi.advanceTimersByTime(1);
      expect(copiedMessage()).toBeUndefined();
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it('renders authoritative process groups without collecting items by kind', async () => {
    const firstGroup = 'process-one';
    const secondGroup = 'process-two';
    const items = [
      {
        ...conversationItem('reasoning-1', 'reasoning', {
          representation: 'summary',
          sections: [{ text: 'First process reasoning marker' }]
        }),
        processGroup: { id: firstGroup, isStart: true as const }
      },
      {
        ...conversationItem('tool-1', 'tool_call', { toolName: 'First process tool marker' }),
        processGroup: { id: firstGroup }
      },
      {
        ...conversationItem('command-1', 'command_execution', {
          command: 'First process command marker'
        }),
        processGroup: { id: firstGroup }
      }
    ];
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [
        conversationTurn(items, {
          id: 'segment-1',
          turnId: 'turn-1',
          segmentIndex: 0,
          status: 'RUNNING'
        }),
        conversationTurn(
          [
            {
              ...conversationItem('reasoning-2', 'reasoning', {
                representation: 'visible_thinking',
                sections: [{ text: 'Second process marker' }]
              }),
              processGroup: { id: secondGroup, isStart: true as const }
            }
          ],
          { id: 'segment-2', turnId: 'turn-1', segmentIndex: 1, status: 'RUNNING' }
        )
      ]
    });

    expect(html.match(/class="process-heading"/gu)).toHaveLength(2);
    expect(html).toContain('data-process-id="process-one"');
    expect(html).toContain('data-process-id="process-two"');
    expect(html.match(/\bprocess-body\b/gu)).toHaveLength(2);
    const markers = [
      'data-process-id="process-one"',
      'data-process-id="process-two"',
      'Second process marker'
    ];
    expect(html).not.toContain('First process reasoning marker');
    expect(html).not.toContain('First process tool marker');
    expect(html).not.toContain('First process command marker');
    // Collapsing affects mounting, not authoritative membership or record order.
    const projected = conversationWorkProcessBlocks([conversationTurn(items)])[0]!;
    expect(projected.preview?.text).toBe('First process reasoning marker');
    expect(
      projected.entries.flatMap(({ displayItem }) =>
        'items' in displayItem ? displayItem.items.map((item) => item.id) : [displayItem.item.id]
      )
    ).toEqual(items.map((item) => item.id));
    const positions = markers.map((marker) => html.indexOf(marker));
    expect(markers.filter((_, index) => positions[index]! < 0)).toEqual([]);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it('uses authoritative Run activity for process disclosure without warning aggregation', async () => {
    const groupId = 'process-live';
    const segment = conversationTurn(
      [
        {
          ...conversationItem(
            'tool-running',
            'tool_call',
            { toolName: 'Still running' },
            'IN_PROGRESS'
          ),
          processGroup: { id: groupId, isStart: true as const }
        },
        {
          ...conversationItem('warning-1', 'warning', { message: 'A visible warning' }),
          processGroup: { id: groupId }
        },
        conversationItem('assistant-reply', 'assistant_message', { text: 'The reply arrived.' })
      ],
      { status: 'SUCCEEDED' }
    );
    const active = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'RUNNING' }]
    )[0]!;
    expect(active).toMatchObject({ sealed: true, active: true, status: 'executing' });
    const activeHtml = await render(
      ConversationWorkProcess,
      { block: active, synchronized: true },
      { default: () => h('span', 'Process details') }
    );
    expect(activeHtml).toMatch(/class="process-heading"[^>]*aria-expanded="true"/u);
    expect(activeHtml).toContain(
      i18n.global.t('conversationProcess.namedActivity', {
        activity: i18n.global.t('conversationProcess.activity.tool'),
        name: 'Still running'
      })
    );
    expect(activeHtml).toContain('process-activity-indicator');
    expect(activeHtml).toContain('mar-busy-indicator');
    expect(activeHtml).not.toContain(i18n.global.t('conversationProcess.warning'));

    const disconnectedHtml = await render(
      ConversationWorkProcess,
      {
        block: active,
        synchronized: false
      },
      { default: () => h('span', 'Cached process details') }
    );
    expect(disconnectedHtml).toMatch(/class="process-heading"[^>]*aria-expanded="true"/u);
    expect(disconnectedHtml).toContain('Cached process details');
    expect(disconnectedHtml).not.toContain('process-activity-indicator');

    const ended = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'SUCCEEDED' }]
    )[0]!;
    expect(ended).toMatchObject({ sealed: true, active: false, status: 'completed' });
    const endedHtml = await render(
      ConversationWorkProcess,
      { block: ended, synchronized: true },
      { default: () => h('span', 'Process details') }
    );
    expect(endedHtml).toMatch(/class="process-heading"[^>]*aria-expanded="false"/u);
    expect(endedHtml).toContain('aria-hidden="true"');
    expect(endedHtml).not.toContain(i18n.global.t('conversationActivity.running'));
    expect(endedHtml).not.toContain('process-activity-indicator');

    const anchoredHtml = await render(
      ConversationWorkProcess,
      { block: ended, synchronized: true, historyHitId: 'historical-reply' },
      { default: () => h('span', 'Historical search result') }
    );
    expect(anchoredHtml).toMatch(/class="process-heading"[^>]*aria-expanded="true"/u);
    expect(anchoredHtml).toContain('Historical search result');

    const partial = conversationWorkProcessBlocks([
      conversationTurn(
        [
          {
            ...conversationItem('tool-partial', 'tool_call', { toolName: 'Loaded suffix' }),
            processGroup: { id: 'process-partial' }
          }
        ],
        { runId: null }
      )
    ])[0]!;
    const partialHtml = await render(
      ConversationWorkProcess,
      { block: partial, synchronized: false },
      { default: () => h('span', 'Partial details') }
    );
    expect(partial.partial).toBe(true);
    expect(partialHtml).toContain(i18n.global.t('conversationProcess.partial'));
    expect(partialHtml).not.toContain('process-activity-indicator');
  });

  it('counts Read file rows rather than calls without mounting closed batch details', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [
        conversationTurn(
          [
            conversationItem('batch', 'tool_call', {
              toolName: 'read',
              toolPresentation: { kind: 'READ', paths: ['src/a.ts', 'src/a.ts', 'test/a.ts'] },
              outputSummary: 'Unopened batch output'
            }),
            conversationItem('repeat', 'tool_call', {
              toolName: 'Read',
              toolPresentation: { kind: 'READ', paths: ['src/a.ts'] }
            }),
            conversationItem('pathless', 'tool_call', { toolPresentation: { kind: 'READ' } })
          ].map((item, index) => ({
            ...item,
            processGroup: { id: 'read-process', ...(index === 0 ? { isStart: true as const } : {}) }
          }))
        )
      ]
    });
    expect(html).toContain(i18n.global.t('toolPresentation.files', { count: 3 }));
    expect(html).not.toContain(i18n.global.t('toolPresentation.calls', { count: 3 }));
    expect(html).not.toContain('conversation-tool-detail');
    expect(html).not.toContain('src/a.ts');
    expect(html).not.toContain('Unopened batch output');
  });

  it('omits an unknown Read file count instead of claiming zero files', async () => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [
        conversationTurn([
          conversationItem('pathless', 'tool_call', { toolPresentation: { kind: 'READ' } })
        ])
      ]
    });
    expect(html).toContain(i18n.global.t('toolPresentation.title.READ'));
    expect(html).not.toContain(i18n.global.t('toolPresentation.files', { count: 0 }));
  });

  it.each([
    ['command_execution', { command: 'echo test' }],
    ['tool_call', { toolName: 'lookup' }],
    ['tool_call', { toolName: 'read', toolPresentation: { kind: 'READ', paths: ['a.ts'] } }]
  ])('keeps a single %s record inside a persistent collapsed group (%j)', async (kind, payload) => {
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([conversationItem('single', kind as string, payload)])]
    });
    expect(html).toMatch(/<details class="conversation-record-group"[^>]*>/u);
    expect(html).not.toMatch(/<details class="conversation-record-group"[^>]*\bopen\b/u);
    expect(html).not.toContain('<div class="conversation-record-group"');
    expect(html).toContain(
      i18n.global.t(
        (payload as { toolPresentation?: unknown }).toolPresentation
          ? 'toolPresentation.files'
          : 'toolPresentation.calls',
        { count: 1 }
      )
    );
  });

  it.each([
    ['IN_PROGRESS', undefined],
    ['COMPLETED', undefined],
    ['FAILED', undefined],
    ['IN_PROGRESS', 'BACKGROUND'],
    ['COMPLETED', 'BACKGROUND'],
    ['FAILED', 'BACKGROUND'],
    ['IN_PROGRESS', 'BLOCKING']
  ])(
    'keeps Node-assigned process IDs around a %s compaction item in %s mode',
    async (status, mode) => {
      const before = {
        ...conversationItem('reasoning-before', 'reasoning', {
          representation: 'summary',
          sections: [{ text: 'Before compact' }]
        }),
        processGroup: { id: 'process-before', isStart: true as const }
      };
      const compact = conversationItem(
        'compact',
        'context_compaction',
        { mode, phase: status === 'COMPLETED' ? 'COMPLETED' : 'STARTED' },
        status
      );
      const after = {
        ...conversationItem('reasoning-after', 'reasoning', {
          representation: 'visible_thinking',
          sections: [{ text: 'After compact' }]
        }),
        processGroup: { id: 'process-after', isStart: true as const }
      };
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        turns: [conversationTurn([before, compact, after], { status: 'RUNNING' })]
      });

      expect(html).toContain('data-process-id="process-before"');
      expect(html).toContain('data-process-id="process-after"');
      expect(html).not.toContain('Before compact');
      const visibleCompact = mode !== 'BACKGROUND' || status === 'COMPLETED';
      const compactMarker = 'data-entry-key="session-1:compact"';
      expect(html.includes(compactMarker)).toBe(visibleCompact);
      const positions = [
        'data-process-id="process-before"',
        ...(visibleCompact ? [compactMarker] : []),
        'data-process-id="process-after"',
        'After compact'
      ].map((marker) => html.indexOf(marker));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((left, right) => left - right));
    }
  );

  it('hides empty reasoning and renders public sections without a separate summary', async () => {
    const empty = conversationItem('reasoning-restored', 'reasoning', {
      sections: [{ text: ' \n\t' }]
    });
    const hidden = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([empty], { status: 'RUNNING' })]
    });
    expect(hidden).not.toContain('conversation-item reasoning reasoning-group');

    const payload = {
      representation: 'summary',
      sections: [{ text: 'Public reasoning without a separate summary' }]
    };
    expect(payload).not.toHaveProperty('summary');
    const restored = { ...empty, payload };
    const shown = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([restored], { status: 'RUNNING' })]
    });
    expect(restored.id).toBe(empty.id);
    expect(shown).toMatch(/class="conversation-item reasoning reasoning-group"/u);
    expect(shown).toContain('Public reasoning without a separate summary');
  });

  it('renders separate Node process IDs around a visible Agent reply', async () => {
    const before = {
      ...conversationItem('reasoning-before', 'reasoning', {
        representation: 'summary',
        sections: [{ text: 'Before reply process marker' }]
      }),
      processGroup: { id: 'process-before-reply', isStart: true as const }
    };
    const reply = conversationItem('reply', 'assistant_message', {
      text: 'The reply establishes a process boundary.'
    });
    const after = {
      ...conversationItem('reasoning-after', 'reasoning', {
        representation: 'unspecified',
        sections: [{ text: 'After reply process marker' }]
      }),
      processGroup: { id: 'process-after-reply', isStart: true as const }
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn([before, reply, after], { status: 'RUNNING' })]
    });

    expect(html).toContain('data-process-id="process-before-reply"');
    expect(html).toContain('data-process-id="process-after-reply"');
    expect(html).not.toContain('Before reply process marker');
    const positions = [
      'data-process-id="process-before-reply"',
      'The reply establishes a process boundary.',
      'data-process-id="process-after-reply"',
      'After reply process marker'
    ].map((marker) => html.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it('preserves manual process disclosure across Run activity updates', async () => {
    class HostNode {
      readonly props: Record<string, unknown> = {};
      readonly children: HostNode[] = [];
      parent: HostNode | null = null;
      constructor(readonly type: string) {}
    }
    const renderer = createRenderer<HostNode, HostNode>({
      patchProp: (node, key, _previous, next) => {
        node.props[key] = next;
      },
      insert: (node, parent, anchor) => {
        node.parent = parent;
        const index = anchor == null ? -1 : parent.children.indexOf(anchor);
        if (index < 0) parent.children.push(node);
        else parent.children.splice(index, 0, node);
      },
      remove: (node) => {
        if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
        node.parent = null;
      },
      createElement: (type) => new HostNode(type),
      createText: () => new HostNode('#text'),
      createComment: () => new HostNode('#comment'),
      setText() {},
      setElementText() {},
      parentNode: (node) => node.parent,
      nextSibling: (node) => {
        if (!node.parent) return null;
        const index = node.parent.children.indexOf(node);
        return node.parent.children[index + 1] ?? null;
      }
    });
    const groupId = 'process-manual';
    const segment = conversationTurn([
      {
        ...conversationItem('tool-active', 'tool_call', { toolName: 'read' }, 'IN_PROGRESS'),
        processGroup: { id: groupId, isStart: true as const }
      }
    ]);
    const active = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'RUNNING' }]
    )[0]!;
    const ended = conversationWorkProcessBlocks(
      [segment],
      [{ id: 'run-1', status: 'SUCCEEDED' }]
    )[0]!;
    const block = shallowRef(active);
    let setupState: Record<string, unknown> | undefined;
    const app = renderer.createApp({
      render: () =>
        h(ConversationWorkProcess, {
          block: block.value,
          synchronized: true,
          onVnodeMounted: (vnode) => {
            setupState = (
              vnode.component as unknown as { readonly setupState: Record<string, unknown> } | null
            )?.setupState;
          }
        })
    });
    app.use(i18n);
    app.provide(ssrContextKey, { modules: new Set<string>() });
    app.config.warnHandler = () => {};
    const root = new HostNode('root');
    app.mount(root);
    const open = () => setupState?.['open'];
    try {
      expect(open()).toBe(true);
      if (setupState === undefined) throw new Error('Missing process component state');
      setupState['manualOpen'] = false;
      await nextTick();
      expect(open()).toBe(false);

      block.value = ended;
      await nextTick();
      expect(open()).toBe(false);

      setupState['manualOpen'] = true;
      await nextTick();
      expect(open()).toBe(true);
      block.value = active;
      await nextTick();
      expect(open()).toBe(true);
    } finally {
      app.unmount();
    }
  });

  it('renders public reasoning text in its Node-assigned process without a progress animation', async () => {
    const reasoning = {
      ...conversationItem(
        'reasoning-visible',
        'reasoning',
        {
          representation: 'visible_thinking',
          sections: [{ text: 'Public reasoning content marker.' }]
        },
        'IN_PROGRESS'
      ),
      processGroup: { id: 'process-reasoning', isStart: true as const }
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      synchronized: true,
      runs: [{ id: 'run-1', status: 'RUNNING' }],
      turns: [conversationTurn([reasoning], { status: 'RUNNING' })]
    });

    expect(html).toContain('data-process-id="process-reasoning"');
    expect(html).toContain('Public reasoning content marker');
    expect(html).not.toContain('reasoning-progress');
  });

  it.each([
    ['  Read files  ', false],
    ['Read  files', true],
    ['Read files again', true],
    [null, true]
  ] as const)(
    'compares the reasoning subtitle with visible activity %s',
    async (activity, visible) => {
      const processGroup = { id: 'activity' };
      const items = [
        {
          ...conversationItem('thought', 'reasoning', {
            activityMode: true,
            sections: [{ text: 'Read files' }]
          }),
          processGroup: { ...processGroup, isStart: true as const }
        },
        {
          ...conversationItem('command', 'command_execution', { activity, command: 'Read files' }),
          processGroup
        }
      ];
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        turns: [conversationTurn(items, { status: 'RUNNING' })]
      });
      expect(html.includes('class="process-summary"')).toBe(activity !== null);
      expect(html.includes('reasoning-subtitle')).toBe(visible);
      expect(/class="conversation-group-preview"[^>]*>Read files</u.test(html)).toBe(
        activity === null
      );
    }
  );

  it.each(['summary', 'visible_thinking', 'unspecified'])(
    'shows %s previews above only the active process and retains its reasoning row',
    async (representation) => {
      const text =
        representation === 'summary'
          ? '**Inspect files**\nFull summary detail'
          : 'Inspect files: full thinking detail\n\nLater paragraph';
      const reasoning = {
        ...conversationItem('preview', 'reasoning', { representation, sections: [{ text }] }),
        processGroup: { id: 'preview-process', isStart: true as const }
      };
      const props = {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status: 'RUNNING' }],
        turns: [conversationTurn([reasoning], { status: 'RUNNING' })]
      };
      const html = await render(ConversationTimeline, props);
      expect(html).toMatch(/class="process-summary"[^>]*>Inspect files<\/p>/u);
      expect(html).toContain('reasoning-group');
      expect(html).not.toContain('reasoning-subtitle');
      const offline = await render(ConversationTimeline, { ...props, synchronized: false });
      expect(offline).not.toContain('class="process-summary"');
      expect(offline).toMatch(/class="reasoning-subtitle"[^>]*>Inspect files<\/span>/u);
      expect(html).not.toContain('full thinking detail');
      expect(html).not.toContain('Full summary detail');
      const closed = await render(ConversationTimeline, { ...props, runs: [] });
      expect(closed).not.toContain('class="process-summary"');
      expect(closed).not.toContain('reasoning-subtitle');
      const sealed = await render(ConversationTimeline, {
        ...props,
        turns: [
          conversationTurn(
            [reasoning, conversationItem('reply', 'assistant_message', { text: 'Public reply' })],
            { status: 'RUNNING' }
          )
        ]
      });
      expect(sealed).not.toContain('class="process-summary"');
      expect(sealed).toContain('Public reply');
    }
  );

  it.each(['SUCCEEDED', 'CANCELLED', 'FAILED'])(
    'hides the top preview after the process Run reaches %s',
    async (status) => {
      const reasoning = {
        ...conversationItem('terminal-preview', 'reasoning', {
          representation: 'summary',
          sections: [{ text: '**Inspect files**\nFull summary detail' }]
        }),
        processGroup: { id: 'terminal-process', isStart: true as const }
      };
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        synchronized: true,
        runs: [{ id: 'run-1', status }],
        turns: [conversationTurn([reasoning], { status })]
      });
      expect(html).toContain('data-process-id="terminal-process"');
      expect(html).not.toContain('class="process-summary"');
      expect(html).toContain('aria-expanded="false"');
    }
  );

  it('renders approval details and gates approval decisions on the supplied Node readiness', async () => {
    const approval = conversationItem(
      'approval-1',
      'approval_request',
      {
        approvalId: 'approval-1',
        approvalStatus: 'PENDING',
        approval: {
          toolName: 'shell',
          reason: 'Confirm the target.',
          input: { command: 'git status', cwd: '/fixture' }
        },
        expiresAt: 1_800_000_000_000
      },
      'PENDING'
    );
    const unavailable = await render(ConversationTimeline, {
      ...timelineProps,
      turns: [conversationTurn([approval])]
    });
    const ready = await render(ConversationTimeline, {
      ...timelineProps,
      nodeReady: true,
      turns: [conversationTurn([approval], { status: 'WAITING_APPROVAL' })]
    });

    expect(unavailable).toContain('shell');
    expect(unavailable).toContain(i18n.global.t('presentation.command'));
    expect(unavailable).toContain('git status');
    expect(unavailable).toContain('/fixture');
    expect(unavailable).toContain('Confirm the target.');
    expect(unavailable).not.toContain(i18n.global.t('generated.conversationApprovals.allow'));
    expect(ready).toContain(i18n.global.t('generated.conversationApprovals.allow'));
    expect(ready).toContain(i18n.global.t('generated.conversationApprovals.deny'));
    expect(ready).toContain('mar-ui-button--primary');
    expect(ready).not.toContain('mar-ui-button--danger');
    expect(ready).toContain(i18n.global.t('generated.conversationApprovals.expires'));
    for (const status of ['APPROVED', 'REJECTED', 'EXPIRED', 'WITHDRAWN'] as const) {
      const settled = await render(ConversationTimeline, {
        ...timelineProps,
        nodeReady: true,
        turns: [
          conversationTurn(
            [{ ...approval, payload: { ...(approval.payload as object), approvalStatus: status } }],
            { status: 'RUNNING' }
          )
        ]
      });
      expect(settled).not.toContain('class="approval-actions"');
      if (status === 'WITHDRAWN') {
        expect(settled).toContain(i18n.global.t('presentation.approvalWithdrawn'));
        expect(settled).toContain('git status');
      }
    }
    const cancelled = await render(ConversationTimeline, {
      ...timelineProps,
      nodeReady: true,
      turns: [conversationTurn([approval], { status: 'CANCELLED' })]
    });
    expect(cancelled).not.toContain('class="approval-actions"');
  });

  it('renders Node-provided input questions and keeps a runless request non-submittable', async () => {
    const question = {
      id: 'scope',
      prompt: 'Which scope should be changed?',
      options: [{ label: 'Public API only', value: 'public-api' }],
      allowOther: true,
      input: 'SINGLE_SELECT' as const
    };
    const html = await render(ConversationTimeline, {
      ...timelineProps,
      nodeReady: true,
      turns: [
        conversationTurn(
          [
            conversationItem('input-1', 'user_input_request', { requestId: 'request-1' }, 'PENDING')
          ],
          { runId: null, status: 'WAITING_INPUT' }
        )
      ],
      userInputQuestions: () => [question]
    });

    expect(html).toContain('Which scope should be changed?');
    expect(html).toContain('Public API only');
    expect(html).toContain(i18n.global.t('generated.conversationTimeline.orEnterAnotherAnswer'));
    const submit = html
      .match(/<button\b[^>]*>[\s\S]*?<\/button>/gu)
      ?.find((button) =>
        button.includes(i18n.global.t('generated.conversationTimeline.submitAnswers'))
      );
    expect(submit).toBeDefined();
    expect(submit).toMatch(/^<button\b[^>]*\sdisabled(?:\s|>|=)/u);
  });

  it('keeps Rewind independent of Run state while gating Rollback on terminal user boundaries', async () => {
    const userMessage = conversationItem(
      'user-1',
      'user_message',
      { text: 'Original user text' },
      'COMPLETED'
    );
    const eligible = await render(ConversationTimeline, {
      ...timelineProps,
      rewindEnabled: true,
      rollbackEnabled: true,
      turns: [
        conversationTurn([userMessage], {
          status: 'FAILED',
          rewind: { before: 'before-1', after: 'after-1' }
        })
      ]
    });
    const running = await render(ConversationTimeline, {
      ...timelineProps,
      rewindEnabled: true,
      rollbackEnabled: true,
      turns: [
        conversationTurn([userMessage], {
          status: 'RUNNING',
          rewind: { before: 'before-1', after: 'after-1' }
        })
      ]
    });

    expect(eligible).toContain(
      i18n.global.t('generated.conversationTimeline.createSessionBranchBeforeMessage')
    );
    expect(eligible).toContain(
      i18n.global.t('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
    );
    expect(running).toContain(
      i18n.global.t('generated.conversationTimeline.createSessionBranchBeforeMessage')
    );
    expect(running).not.toContain(
      i18n.global.t('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
    );
    const disabled = await render(ConversationTimeline, {
      ...timelineProps,
      rewindEnabled: false,
      rollbackEnabled: false,
      turns: [conversationTurn([userMessage], { rewind: { before: 'before-1', after: 'after-1' } })]
    });
    expect(disabled).not.toContain(
      i18n.global.t('generated.conversationTimeline.createSessionBranchBeforeMessage')
    );
    expect(disabled).not.toContain(
      i18n.global.t('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
    );
  });

  it.each(['user_message', 'assistant_message'])(
    'distinguishes branch and rollback icons on %s actions',
    async (kind) => {
      const html = await render(ConversationTimeline, {
        ...timelineProps,
        rewindEnabled: true,
        rollbackEnabled: true,
        turns: [
          conversationTurn([conversationItem('message-1', kind, { text: 'History boundary' })], {
            rewind: { before: 'before-1', after: 'after-1' }
          })
        ]
      });
      const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/gu) ?? [];
      const branchLabel = i18n.global.t(
        kind === 'user_message'
          ? 'generated.conversationTimeline.createSessionBranchBeforeMessage'
          : 'generated.conversationTimeline.createSessionBranchAfterTurn'
      );
      const branch = buttons.find((button) => button.includes(`aria-label="${branchLabel}"`));
      expect(branch).toBeDefined();
      expect(branch).toContain('data-mar-icon="branch"');
      expect(branch).not.toContain('data-mar-icon="undo"');
      const rollbackLabel = i18n.global.t(
        'generated.conversationTimeline.rollbackConversationBeforeThisMessage'
      );
      const rollback = buttons.find((button) => button.includes(`aria-label="${rollbackLabel}"`));
      if (kind === 'user_message') {
        expect(rollback).toBeDefined();
        expect(rollback).toContain('data-mar-icon="undo"');
        expect(rollback).not.toContain('data-mar-icon="branch"');
      } else {
        expect(rollback).toBeUndefined();
      }
    }
  );

  it('renders optional attachment and generated-image previews through the dialog boundary', async () => {
    const attachment = {
      id: 'attachment-1',
      file: { name: 'upload.png' },
      previewUrl: '/uploads/upload.png',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      receivedBytes: 1,
      status: 'COMPLETED'
    };
    const upload = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment,
      conversationOpen: false,
      conversation: undefined
    });
    const emptyUpload = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment: undefined,
      conversationOpen: false,
      conversation: undefined
    });
    const previews = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment,
      conversationOpen: true,
      conversation: { name: 'generated.png', url: '/runs/generated.png' }
    });
    const empty = await render(ImagePreviewDialogs, {
      attachmentOpen: true,
      attachment: undefined,
      conversationOpen: true,
      conversation: undefined
    });

    for (const [name, icon] of [
      ['七类分组最新动态', 'image'],
      ['pasted-text.TXT', 'image'],
      ['diagram.svg', 'vector']
    ] as const) {
      const preview = await render(ImagePreviewDialogs, {
        attachmentOpen: false,
        attachment: undefined,
        conversationOpen: true,
        conversation: { name, url: '/runs/generated.png' }
      });
      expect(preview).toContain(`data-dialog-title="${name}"`);
      expect(preview).toContain(`#mar-file-${icon}`);
    }
    expect(emptyUpload).toContain('#mar-file-image');
    expect(empty).toContain('#mar-file-image');
    expect(previews.match(/data-dialog-title=/gu)).toHaveLength(1);
    expect(upload).toContain('data-dialog-title="upload.png"');
    expect(upload).toContain('data-source="/uploads/upload.png" data-name="upload.png"');
    expect(previews).toContain('data-dialog-title="generated.png"');
    expect(previews).toContain('data-source="/runs/generated.png" data-name="generated.png"');
    expect(emptyUpload).toContain(
      `data-dialog-title="${i18n.global.t('generated.imagePreviewDialogs.attachmentPreview')}"`
    );
    expect(empty).toContain(
      `data-dialog-title="${i18n.global.t('generated.imagePreviewDialogs.imagePreview')}"`
    );
    expect(empty).not.toContain('decoded-preview-image-stub');
  });
});
