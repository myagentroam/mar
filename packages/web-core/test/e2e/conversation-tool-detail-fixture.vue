<script setup lang="ts">
import { computed, ref, provide } from 'vue';
import type { ConversationItem, ConversationTurn } from '../../src/model/workbench.js';
import ConversationToolDetail from '../../src/view/conversation/tool-detail/ConversationToolDetail.vue';
import ConversationDetailPreview from '../../src/view/conversation/ConversationDetailPreview.vue';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';
import { goalMessage } from './support/localized-fixture-data.js';

import ConversationTimeline from '../../src/view/conversation/ConversationTimeline.vue';

type ToolDetailFixtureItem = Omit<ConversationItem, 'payload'> & {
  payload: Record<string, unknown>;
};

import {
  createMiniAppCatalogService,
  MINI_APP_CATALOG
} from '../../src/service/mini-apps/mini-app-catalog-service.js';
import { installExtensions } from '../../src/service/mini-apps/workbench-extensions.js';
const scene = new URL(location.href).searchParams.get('delivery-scene');
const redelivery = ref(false);
const changedPath = ref('');
const single = scene === 'single' || scene === 'redelivery';
const mixed = scene === 'mixed';
const running = scene === 'running';
const reports = [
  scene === 'gif' ? ['demo.GIF', 'Demo'] : ['sales.html', '销售看板'],
  ['budget.xlsx', '渠道预算明细'],
  ['review.pptx', '季度复盘汇报']
];
if (scene === 'redelivery') reports[0] = ['todolist.png', 'Checklist'];
if (scene === 'mobile')
  reports[1] = ['reports/' + 'quarterly'.repeat(16) + '.xlsx', '渠道预算明细'];
if (scene === 'odd') {
  reports.splice(1, 0, ['revenue.png', '月度收入']);
  reports.splice(3, 0, ['orders.png', '月度订单']);
  reports.push(['growth.png', '用户增长']);
}
const deliveryProbe = new URL(location.href).searchParams.has('file-delivery');
const artifactMode = new URL(location.href).searchParams.get('mini-app-artifact');
const artifactProbe = artifactMode !== null;
if (artifactProbe) {
  const draftOnly = artifactMode === 'draft' || artifactMode === 'extension';
  const manifest = {
    name: 'Delivery probe',
    ...(artifactMode === 'widget' ? { description: 'Widget details' } : {}),
    ...(artifactMode === 'extension'
      ? { extension: { entry: 'extension.js' } }
      : {
          ...(artifactMode !== 'widget' && { app: { entry: 'index.html' } }),
          widget: { entry: 'widget.html' }
        })
  };
  const catalog = createMiniAppCatalogService({
    request: async <T,>(path: string) =>
      ({
        items:
          path === '/api/experimental/apps'
            ? [
                {
                  appId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                  publishedSnapshotId: draftOnly ? null : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                  draftSnapshotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                  draft: manifest,
                  published: draftOnly ? null : manifest,
                  canManage: draftOnly,
                  organizationId: null,
                  canShare: true,
                  enabled: true,
                  pinOrder: null
                }
              ]
            : []
      }) as T
  });
  provide(MINI_APP_CATALOG, catalog);
  if (artifactMode === 'extension') {
    installExtensions(
      catalog,
      ref('fixture'),
      () => 'connection',
      ref({}),
      () => {}
    );
  } else void catalog.refresh();
}
const integrated = new URL(location.href).searchParams.has('timeline');
const compactProbe = new URL(location.href).searchParams.get('compact-probe');
const compactInstalled = ref(compactProbe === 'history');
const listLayout = new URL(location.href).searchParams.has('list-layout');
const listDesign = new URL(location.href).searchParams.has('list-design');
const fileCards = new URL(location.href).searchParams.has('file-cards');
const longFileName = `conversation-tool-detail-fixture-${'long-name-'.repeat(12)}preview.vue`;
const longFilePath = `C:\\workspace\\packages\\web-core\\test\\e2e\\${longFileName}`;
const openedFile = ref('');
const openedChange = ref('');
const longAgentTitle =
  'Check regression coverage: ' + 'Desktop, mobile, clipboard and keyboard checks. '.repeat(4);
const listSamples: ConversationItem[] = [
  {
    id: 'list-files',
    kind: 'file_change',
    status: 'COMPLETED',
    processGroup: { id: 'process' },
    payload: {
      changes: fileCards
        ? [
            ...['assets/illustrations/pelican.svg', 'src/preview.ts', 'src/preview.ts'].map(
              (path, index) => ({
                path,
                change: index === 0 ? 'ADDED' : 'MODIFIED',
                additions: index === 0 ? 144 : 18,
                deletions: index === 0 ? 0 : 6,
                changeId: `00000000-0000-4000-8000-00000000000${index}`,
                diff: {
                  status: 'available',
                  source: 'TOOL_CHANGE',
                  resourceRef: `00000000-0000-4000-8000-00000000001${index}`,
                  format: 'unified-diff',
                  byteSize: 120,
                  sha256: '0'.repeat(64)
                }
              })
            ),
            { path: longFilePath, change: 'RENAMED' },
            {
              path: 'assets/illustrations/line\nbreak/pelican.png',
              change: 'MODIFIED',
              diff: { status: 'unavailable', reason: 'binary' }
            }
          ]
        : ['ADDED', 'MODIFIED', 'DELETED', 'RENAMED', 'COPIED', 'TYPE_CHANGED'].map((change) => ({
            path: listDesign
              ? `src/conversation/${change.toLowerCase()}.ts`
              : `src/nested/long-path-for-layout-check/${change.toLowerCase()}.ts`,
            change,
            additions: 12,
            deletions: 3
          }))
    }
  },
  {
    id: 'list-agents',
    kind: 'tool_call',
    status: 'COMPLETED',
    processGroup: { id: 'process' },
    payload: {
      toolName: 'agent_list',
      agentOperation: {
        action: 'LIST',
        scope: 'tree',
        detail: {},
        targets: [
          { agentId: 'review', title: 'Review native tool details', status: 'RUNNING' },
          {
            agentId: 'tests',
            title: listDesign ? 'Check regression coverage' : longAgentTitle,
            status: 'IDLE'
          },
          { agentId: 'docs', title: 'Verify documentation links', status: 'SUCCEEDED' }
        ]
      }
    }
  }
];
const spacingProbe = new URL(location.href).searchParams.has('spacing-probe');
const spacingCases: [string, Record<string, unknown>][] = [
  ['generic-input', { inputSummary: 'Only input' }],
  ['generic-output', { output: { blocks: [{ channel: 'TEXT', text: 'Only output' }] } }],
  [
    'generic-sections',
    { inputSummary: 'Input', output: { blocks: [{ channel: 'TEXT', text: 'Output' }] } }
  ],
  [
    'execution-output',
    {
      toolPresentation: {
        kind: 'EXECUTION',
        execution: { kind: 'CONTROL', output: [{ channel: 'STDOUT', text: 'Only output' }] }
      }
    }
  ],
  [
    'execution-error',
    {
      toolPresentation: {
        kind: 'EXECUTION',
        execution: { kind: 'CONTROL', error: { code: 'EXEC_FAILED', message: 'Only error' } }
      }
    }
  ],
  [
    'execution-heading',
    {
      toolPresentation: {
        kind: 'EXECUTION',
        execution: { kind: 'CONTROL', toolName: 'run_command_wait' }
      }
    }
  ],
  ['skill-error', { toolPresentation: { kind: 'SKILL' }, errorCode: 'SKILL_FAILED' }],
  ['skill-heading', { toolPresentation: { kind: 'SKILL', name: 'Only skill' } }],
  ['search-heading', { toolPresentation: { kind: 'WEB_SEARCH' } }],
  ['fetch-heading', { toolPresentation: { kind: 'WEB_FETCH' } }],
  ['tool-search-query', { toolPresentation: { kind: 'TOOL_SEARCH', query: 'Only query' } }],
  ['tool-search-heading', { toolName: 'tool_search', toolPresentation: { kind: 'TOOL_SEARCH' } }]
];
const spacingSamples: ConversationItem[] = spacingCases.map(([id, payload]) => ({
  id,
  kind: 'tool_call',
  status: 'COMPLETED',
  payload
}));
const outputUpdates = new URL(location.href).searchParams.has('updates');
const performanceProbe = new URL(location.href).searchParams.has('performance');
const previewProbe = new URL(location.href).searchParams.has('preview-probe');
const lifecycleProbe = new URL(location.href).searchParams.has('lifecycle-probe');
const lifecycleMounted = ref(true);
const showLifecycleSlot = ref(false);
const pendingCopy = ref<() => void>();
const copyCompleted = ref(false);
const lifecycleItem: ConversationItem = {
  id: 'lifecycle',
  kind: 'reasoning',
  status: 'COMPLETED',
  payload: {}
};
const localeItem: ConversationItem = {
  id: 'locale',
  kind: 'tool_call',
  status: 'COMPLETED',
  payload: {
    toolName: 'custom',
    inputSummary: '  input stays\n  unchanged\n',
    output: {
      blocks: [
        { channel: 'TEXT', text: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') }
      ]
    }
  }
};
const probeText = ref('wrapped content '.repeat(50));
const sessionVersion = ref(0);
const webLayout = new URL(location.href).searchParams.has('web-layout');
const readAssociation = new URL(location.href).searchParams.has('read-association');
const readPath = new URL(location.href).searchParams.get('read-path') ?? '/fixture/example.ts';
const readTruncation = new URL(location.href).searchParams.get('read-truncation');
const longPreview = new URL(location.href).searchParams.has('preview');
const dropReadAssociation = ref(false);
const readText = '  first file\r\nsecond line\r\n';
const readManyRanges = new URL(location.href).searchParams.has('read-many-ranges');
const readResults = readManyRanges
  ? Array.from({ length: 16 }, (_, index) => ({
      path: readPath,
      startLine: index * 100 + 1,
      endLine: (index + 1) * 100,
      contentRange: {
        channel: 'TEXT' as const,
        start: index * readText.length,
        end: (index + 1) * readText.length
      }
    }))
  : [
      {
        path: readPath,
        startLine: 3,
        endLine: 4,
        contentRange: { channel: 'TEXT' as const, start: 0, end: readText.length }
      }
    ];
const detailOutput = ref<{ blocks: { channel: 'TEXT'; text: string }[]; truncation?: 'SOURCE' }>();
if (longPreview)
  detailOutput.value = {
    blocks: [
      {
        channel: 'TEXT',
        text: Array.from({ length: 40 }, (_, index) => `Returned line ${index + 1}`).join('\n')
      }
    ]
  };
const failed = ref(false);
const copyError = ref(false);
const copied = ref('');
const command = ref<ToolDetailFixtureItem>({
  id: 'exec-a',
  kind: 'command_execution',
  status: 'IN_PROGRESS',
  segmentId: 'segment-a',
  payload: {
    toolName: 'run_command',
    inputPresentation: { language: 'bash' },
    command: 'printf test',
    cwd: '/fixture',
    exitCode: null,
    output: {
      blocks: [
        { channel: 'STDOUT', text: 'visible stdout' },
        { channel: 'STDERR', text: 'visible stderr' }
      ]
    },
    toolPresentation: {
      kind: 'EXECUTION',
      execution: {
        kind: 'SHELL'
      }
    }
  }
});
if (new URL(location.href).searchParams.has('long')) {
  command.value.payload = {
    ...command.value.payload,
    command:
      'observe.result(await tools.run_command({command: "pnpm --filter @myagentroam/web-core test && pnpm --filter @myagentroam/web-console typecheck", cwd: "/workspace/project", yieldMs: 1000}));',
    cwd: null,
    toolPresentation: {
      kind: 'EXECUTION',
      execution: {
        kind: 'CODE'
      }
    }
  };
}
const detailSamples: ToolDetailFixtureItem[] = [
  {
    id: 'generic',
    kind: 'tool_call',
    status: 'FAILED',
    payload: {
      toolName: 'inspect',
      title: 'Inspect fixture',
      inputSummary: 'Preserved input',
      output: {
        blocks: [{ channel: 'TEXT', text: 'Partial inspection output' }],
        truncation: 'SOURCE'
      },
      progressLabel: 'Stopped at the last file',
      errorCode: 'INSPECTION_FAILED'
    }
  },
  {
    id: 'thinking',
    kind: 'reasoning',
    status: 'COMPLETED',
    payload: {
      sections: [
        { text: 'Inspect the output, then verify the relevant files.\nKeep the changes focused.' }
      ],
      representation: 'visible_thinking'
    }
  },
  {
    id: 'read',
    kind: 'tool_call',
    status: 'COMPLETED',
    payload: {
      toolName: 'read',
      inputSummary: readPath,
      outputSummary: '1: export const result = true;',
      ...(readAssociation
        ? {
            output: {
              blocks: [{ channel: 'TEXT', text: readText.repeat(readResults.length) }],
              ...(readTruncation === 'HEAD' || readTruncation === 'SOURCE'
                ? { truncation: readTruncation }
                : {})
            }
          }
        : {}),
      toolPresentation: {
        kind: 'READ',
        paths: [readPath],
        ...(readAssociation ? { results: readResults } : {})
      }
    }
  },
  {
    id: 'search',
    kind: 'tool_call',
    status: 'COMPLETED',
    payload: {
      toolName: 'web_search',
      inputSummary: 'documentation',
      outputSummary: 'Relevant documentation found.',
      toolPresentation: {
        kind: 'WEB_SEARCH',
        query: 'documentation',
        sources: [
          {
            title: 'Example documentation',
            url: 'https://example.com/docs',
            snippet: 'A plain-text search summary. <plain summary>'
          }
        ]
      }
    }
  },
  {
    id: 'fetch',
    kind: 'tool_call',
    status: 'COMPLETED',
    payload: {
      toolName: 'web_fetch',
      inputSummary: 'https://example.com/docs',
      outputSummary:
        'The requested page content.\nThe next paragraph remains in the same reading surface.',
      toolPresentation: {
        kind: 'WEB_FETCH',
        url: 'https://example.com/docs',
        title: 'Example documentation'
      }
    }
  },
  {
    id: 'child',
    kind: 'tool_call',
    status: 'COMPLETED',
    payload: {
      toolName: 'agent_send',
      subagentOperation: 'MESSAGE',
      subagentId: 'child-session',
      title: 'Review the change',
      inputSummary: 'Review the relevant files.',
      outputSummary: 'Message delivered.'
    }
  }
];
if (spacingProbe) {
  detailSamples.push(
    {
      id: 'spacing-file',
      kind: 'file_change',
      status: 'COMPLETED',
      payload: {
        changes: [{ path: '/fixture/spacing.ts', change: 'ADDED', additions: 1, deletions: 0 }]
      }
    },
    {
      id: 'spacing-plan-steps',
      kind: 'plan',
      status: 'COMPLETED',
      payload: { steps: [{ text: 'Only step' }] }
    },
    {
      id: 'spacing-plan-intro',
      kind: 'plan',
      status: 'COMPLETED',
      payload: { explanation: 'Plan introduction', steps: [{ text: 'Following step' }] }
    },
    {
      id: 'spacing-image',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'generate_image',
        toolCategory: 'IMAGE_GENERATION',
        outputSummary: 'Image generation detail'
      }
    }
  );
}
if (new URL(location.href).searchParams.has('reasoning-pair')) {
  detailSamples.splice(detailSamples.findIndex((item) => item.kind === 'reasoning') + 1, 0, {
    id: 'thinking-next',
    kind: 'reasoning',
    status: 'COMPLETED',
    payload: {
      sections: [{ text: 'Check the shared reading start.' }],
      representation: 'visible_thinking'
    }
  });
}
if (new URL(location.href).searchParams.has('execution-input')) {
  command.value.payload = {
    ...command.value.payload,
    command: 'for dir in src test; do\n  echo "web-core/$dir"\ndone',
    cwd: '/workspace/packages',
    exitCode: 0,
    output: { blocks: [{ channel: 'STDOUT', text: 'web-core/src\nweb-core/test' }] }
  };
  const literal = "<<'SH'\nsed -n '1,3p' src/index.ts\nSH";
  const prefix = 'const cmd=';
  detailSamples.push({
    id: 'raw-code',
    kind: 'command_execution',
    status: 'COMPLETED',
    payload: {
      toolName: 'run_code',
      command:
        prefix +
        literal +
        '\nconst r=await tools.run_command({command:cmd});observe.text(r.data.stdout)',
      inputPresentation: {
        language: 'javascript',
        heredocRanges: [[prefix.length, prefix.length + literal.length]]
      },
      output: {
        blocks: [{ channel: 'TEXT', text: 'export function total(a, b) {\n  return a + b;\n}' }]
      },
      toolPresentation: { kind: 'EXECUTION', execution: { kind: 'CODE' } }
    }
  });
}
const detailLayout = new URL(location.href).searchParams.has('detail-layout');
const moreSkills = ref(false);
if (detailLayout) {
  detailSamples.push(
    {
      id: 'skill-layout',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'skill',
        inputSummary: 'original skill request',
        output: {
          blocks: [{ channel: 'TEXT', text: 'Complete skill output is copied, not displayed.' }]
        },
        toolPresentation: {
          kind: 'SKILL',
          name: 'mar-web-spec',
          description:
            'Design <plain> interfaces.\nKeep the original description and its line breaks.'
        }
      }
    },
    {
      id: 'code-layout',
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        toolName: 'run_code',
        inputPresentation: { language: 'javascript' },
        command:
          'const result = await tools.read({reads:[{path:"src/fixture.ts"}]});\nobserve.result(result);',
        output: { blocks: [{ channel: 'TEXT', text: 'Observed the requested file.' }] },
        toolPresentation: { kind: 'EXECUTION', execution: { kind: 'CODE' } }
      }
    }
  );
}
if (webLayout) {
  const search = detailSamples.find((item) => item.id === 'search')!;
  search.payload = {
    toolName: 'web_search',
    inputSummary: '{"query":"documentation","options":"copy-only input"}',
    outputSummary: 'Redundant source output is preserved in the copied public record.',
    toolPresentation: {
      kind: 'WEB_SEARCH',
      query: 'Documentation and release notes',
      sources: [
        {
          title: 'Example documentation',
          url: 'https://example.com/docs',
          snippet: 'A plain-text search summary. <plain summary>'
        },
        { url: 'https://example.com/' + 'long-path-segment/'.repeat(12) },
        ...Array.from({ length: 5 }, (_, index) => ({
          title: `Release notes ${index + 1}`,
          url: `https://example.com/releases/${index + 1}`,
          snippet: 'Returned search excerpt. '.repeat(8)
        })),
        {
          title: '<unsafe title>',
          url: 'javascript:alert(1)',
          snippet: '<script>plain text only<\/script>'
        }
      ]
    }
  };
  const fetch = detailSamples.find((item) => item.id === 'fetch')!;
  fetch.payload = {
    toolName: 'web_search',
    inputSummary: '{"type":"open_page","url":"https://example.com/old"}',
    output: {
      blocks: [
        {
          channel: 'TEXT',
          text: Array.from(
            { length: 30 },
            (_, index) => `Returned page paragraph ${index + 1}.`
          ).join('\n\n')
        }
      ],
      truncation: 'SOURCE'
    },
    toolPresentation: {
      kind: 'WEB_FETCH',
      title: 'Example documentation',
      requestUrl: 'https://example.com/old',
      url: 'https://example.com/docs',
      status: 200,
      mode: 'browser',
      contentType: 'text/plain'
    }
  };
}

if (new URL(location.href).searchParams.has('specialized')) {
  detailSamples.push(
    {
      id: 'image',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'view_image',
        toolPresentation: {
          kind: 'IMAGE_VIEW',
          path: '/fixture/image.png',
          mimeType: 'image/png',
          width: 30,
          height: 20
        }
      }
    },
    {
      id: 'tool-search',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'tool_search',
        toolPresentation: { kind: 'TOOL_SEARCH', query: 'find tool', tools: ['mcp__example'] }
      }
    }
  );
}
if (new URL(location.href).searchParams.has('whiteboard-cards')) {
  detailSamples.push(
    {
      id: 'whiteboard-update',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'whiteboard',
        inputSummary: '{"action":"update"}',
        outputSummary: '{"changed":false}',
        toolPresentation: {
          kind: 'EXTENSION',
          name: 'whiteboard',
          data: {
            action: 'update',
            boardAgentId: 'board-owner',
            boardRevision: 0,
            operationCount: 1,
            changed: false
          }
        }
      }
    },
    {
      id: 'whiteboard-join',
      kind: 'tool_call',
      status: 'FAILED',
      payload: {
        toolName: 'whiteboard',
        errorCode: 'WHITEBOARD_UNAVAILABLE',
        errorMessage: 'Board is not active.',
        whiteboardOperation: { action: 'join', boardAgentId: 'unknown-owner' }
      }
    },
    {
      id: 'whiteboard-running',
      kind: 'tool_call',
      status: 'IN_PROGRESS',
      payload: {
        toolName: 'whiteboard',
        progressLabel: 'Running',
        whiteboardOperation: { action: 'read', boardAgentId: 'board-owner' }
      }
    },
    {
      id: 'whiteboard-cancelled',
      kind: 'tool_call',
      status: 'CANCELLED',
      payload: {
        toolName: 'whiteboard',
        whiteboardOperation: { action: 'leave' }
      }
    }
  );
}
if (new URL(location.href).searchParams.has('whiteboard-results')) {
  const receipts = [
    { action: 'read', boardAgentId: 'shared-board', entryCount: 3 },
    { action: 'read', boardAgentId: 'empty-board', entryCount: 0 },
    {
      action: 'update',
      boardAgentId: 'shared-board',
      boardAgentName: '交付评审',
      changed: true,
      entryChanges: { entries: ['保留兼容接口', '新增回归覆盖'], removedCount: 1, truncated: true }
    },
    { action: 'join', boardAgentId: 'shared-board', changed: false },
    { action: 'leave', changed: false },
    { action: 'leave', boardAgentId: 'shared-board', boardAgentName: '交付评审', changed: true }
  ];
  detailSamples.push(
    ...receipts.map((data, index): ToolDetailFixtureItem => ({
      id: `whiteboard-result-${index}`,
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'whiteboard',
        toolPresentation: { kind: 'EXTENSION', name: 'whiteboard', data },
        outputSummary: '{"raw":"fixture receipt"}',
        ...(index === 0 ? { outputSummaryTruncated: true } : {})
      }
    }))
  );
}
if (new URL(location.href).searchParams.has('agent-cards')) {
  const params = new URL(location.href).searchParams;
  detailSamples.push({
    id: 'native-agent-card',
    kind: 'tool_call',
    status: 'COMPLETED',
    payload: {
      namespace: 'codex',
      toolName: 'spawn_agent',
      title: 'Native review',
      subagentOperation: 'START',
      subagentCallDetail: { message: 'Inspect the native change.' },
      inputSummary: '{"message":"Inspect the native change."}'
    }
  });
  const stopTruncation = new URL(location.href).searchParams.get('stop-truncation');
  const singleWait = new URL(location.href).searchParams.has('agent-wait-single');
  const waitMs = new URL(location.href).searchParams.has('wait-zero') ? 0 : 300000;
  const task = {
    agentId: 'peer',
    sessionId: 'peer',
    title: new URL(location.href).searchParams.has('long-title')
      ? 'UnbrokenTitle'.repeat(35)
      : 'Review the boundary'
  };
  for (const [action, detail, targets, output] of [
    [
      'START',
      { title: task.title, message: 'Initial task\nwith a second line.' },
      [task],
      'start receipt'
    ],
    [
      'SEND',
      params.has('agent-goal')
        ? { message: goalMessage, messageIsGoal: true }
        : { message: 'Please check the patch.', delivery: 'QUEUE' },
      [task],
      'send receipt'
    ],
    [
      'WAIT',
      { wait: { waitFor: 'completion', waitMs, ...(singleWait ? {} : { mode: 'any' }) } },
      singleWait
        ? [task]
        : [
            { ...task, status: 'SUCCEEDED', message: 'Finished review.' },
            { agentId: 'other', title: 'Other task', status: 'RUNNING', message: 'Still working.' }
          ],
      'wait receipt'
    ],
    [
      'LIST',
      {},
      [
        { ...task, status: 'SUCCEEDED' },
        { agentId: 'other', title: 'Other task', status: 'IDLE' }
      ],
      'list receipt'
    ],
    [
      'VIEW',
      {},
      [{ ...task, status: 'SUCCEEDED', message: 'Public view result.' }],
      'view receipt'
    ],
    ['STOP', {}, [task], '{"status":"accepted"}\n']
  ] as const) {
    detailSamples.push({
      id: `card-${action}`,
      kind: 'tool_call',
      status: action === 'WAIT' && singleWait ? 'IN_PROGRESS' : 'COMPLETED',
      payload: {
        toolName: `agent_${action.toLowerCase()}`,
        inputSummary: 'Hidden public input',
        inputTruncated: true,
        agentOperation: {
          action,
          targets: action === 'LIST' && params.has('empty-list') ? [] : targets,
          ...(action === 'LIST' ? { scope: params.get('list-scope') ?? 'tree' } : {}),
          detail
        },
        output: {
          blocks: [{ channel: 'TEXT', text: output }],
          ...(action === 'STOP' && (stopTruncation === 'HEAD' || stopTruncation === 'SOURCE')
            ? { truncation: stopTruncation }
            : {})
        }
      }
    });
  }
}
if (new URL(location.href).searchParams.has('compact-tools')) {
  for (const [id, toolName, presentation] of [
    [
      'compact-search',
      'tool_search',
      {
        kind: 'TOOL_SEARCH',
        query: 'tools <query>',
        tools: Array.from({ length: 20 }, (_, index) => `tool_result_${index + 1}`)
      }
    ],
    [
      'compact-sleep',
      'sleep',
      { kind: 'SLEEP', durationMs: 1200, elapsedMs: 800, wakeReason: 'steer' }
    ],
    [
      'compact-image',
      'view_image',
      {
        kind: 'IMAGE_VIEW',
        path: '/fixture/example.png',
        mimeType: 'image/png',
        width: 800,
        height: 600,
        sourceWidth: 1600,
        sourceHeight: 1200
      }
    ]
  ] as const) {
    detailSamples.push({
      id,
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName,
        title: toolName,
        inputSummary: 'raw input for copying',
        toolPresentation: presentation
      }
    });
  }
}
if (new URL(location.href).searchParams.has('external-web')) {
  for (const [toolName, presentation] of [
    ['WebSearch', { kind: 'WEB_SEARCH', query: 'Native documentation query' }],
    ['WebFetch', { kind: 'WEB_FETCH', requestUrl: 'https://example.com/native-page' }]
  ] as const) {
    detailSamples.push({
      id: `external-${toolName}`,
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName,
        inputSummary: '{"original":"copy-only native input"}',
        outputSummary: 'Native public output',
        toolPresentation: { ...presentation, detailOnly: true }
      }
    });
  }
}
if (new URL(location.href).searchParams.has('wait-titles')) {
  const source = {
    kind: 'SHELL' as const,
    text: `pnpm test --filter fixture ${'long-argument-'.repeat(24)}`,
    truncated: false
  };
  for (const [toolName, targetId, executionSource] of [
    ['run_command_wait', 'p_known', source],
    [
      'run_code_wait',
      'c_known',
      {
        kind: 'CODE',
        text: `await tools.run_command({ command: "${source.text}" });\nawait tools.agent_wait({ agentId: "peer" });`,
        truncated: false
      }
    ],
    ['run_command_wait', 'p_unknown', undefined],
    ['run_code_wait', 'c_unknown', undefined]
  ] as const) {
    detailSamples.push({
      id: `wait-title-${targetId}`,
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        command: '',
        toolPresentation: {
          kind: 'EXECUTION',
          execution: {
            kind: 'CONTROL',
            toolName,
            action: 'poll',
            targetId,
            ...(executionSource === undefined ? {} : { source: executionSource })
          }
        }
      }
    });
  }
}
const compactTurns = computed<ConversationTurn[]>(() => {
  const installed = compactInstalled.value;
  const status = installed ? 'COMPLETED' : 'IN_PROGRESS';
  const phase = installed ? 'COMPLETED' : 'STARTED';
  return [
    {
      id: 'compact-work',
      sessionId: 'compact-session',
      runId: 'compact-work-run',
      status: installed ? 'SUCCEEDED' : 'RUNNING',
      items: [
        {
          ...command.value,
          status: 'COMPLETED',
          processGroup: { id: 'compact-work', isStart: true }
        },
        {
          id: 'before-compact',
          kind: 'reasoning',
          status: 'COMPLETED',
          processGroup: { id: 'compact-work' },
          payload: {
            representation: 'summary',
            sections: [{ index: 0, text: 'Work started' }]
          }
        },
        {
          id: 'automatic-compact',
          kind: 'context_compaction',
          status,
          payload: { mode: 'BLOCKING', trigger: 'AUTOMATIC', phase }
        },
        {
          id: 'after-compact',
          kind: 'reasoning',
          status: 'COMPLETED',
          processGroup: installed ? { id: 'compact-tail', isStart: true } : { id: 'compact-work' },
          payload: {
            representation: 'summary',
            sections: [{ index: 0, text: 'Work continued' }]
          }
        }
      ]
    },
    ...(installed
      ? [
          {
            id: 'compact-command',
            sessionId: 'compact-session',
            runId: 'compact-command-run',
            status: 'SUCCEEDED',
            items: [
              {
                id: 'manual-compact',
                kind: 'context_compaction',
                status: 'COMPLETED',
                payload: { mode: 'BLOCKING', trigger: 'MANUAL', phase: 'COMPLETED' }
              }
            ]
          }
        ]
      : [])
  ];
});
const groupPreviewProbe = new URL(location.href).searchParams.has('group-previews');
const appended = ref(false);
function previewSamples(): ConversationItem[] {
  const samples: ConversationItem[] = [];
  const add = (kind: string, payload: unknown) =>
    samples.push({
      id: 'preview-' + samples.length,
      kind,
      payload,
      status: 'COMPLETED',
      processGroup: { id: 'process' }
    });
  add('tool_call', { toolPresentation: { kind: 'WEB_SEARCH', query: 'HTML details' } });
  add('tool_call', { toolPresentation: { kind: 'WEB_FETCH', title: 'The Details element' } });
  add('tool_call', {
    toolPresentation: { kind: 'READ', paths: ['src/util/conversation-presentation.ts'] }
  });
  add('tool_call', { toolName: 'tool_search' });
  add('tool_call', {
    agentOperation: {
      action: 'WAIT',
      targets: [{ agentId: 'child', title: 'Luna', message: 'Hidden message' }]
    }
  });
  add('file_change', { changes: [{ path: 'src/ConversationTimeline.vue', change: 'MODIFIED' }] });
  if (appended.value) {
    add('tool_call', {
      toolPresentation: {
        kind: 'WEB_SEARCH',
        query: 'site:developer.mozilla.org Map.groupBy JavaScript reference',
        sourceCount: 10
      }
    });
    add('command_execution', { activity: '读取 MDN 集合分组文档', command: 'node docs.js' });
    add('tool_call', {
      toolPresentation: { kind: 'WEB_FETCH', title: 'Map.groupBy() - JavaScript | MDN' }
    });
  }
  return samples;
}

const regularTurns = computed<ConversationTurn[]>(() => [
  {
    id: 'turn',
    sessionId: `session-${sessionVersion.value}`,
    runId: 'run',
    status: running ? 'RUNNING' : scene === 'failed' ? 'FAILED' : 'SUCCEEDED',
    items: [
      {
        id: 'user',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: {
          text: scene
            ? single
              ? '帮我做一份交互式销售看板。'
              : '准备季度复盘的销售看板、预算表和汇报 PPT。' + (mixed ? '再把原始素材打包。' : '')
            : 'Check the command output'
        }
      },
      { ...command.value, status: 'COMPLETED', processGroup: { id: 'process', isStart: true } },
      ...(groupPreviewProbe ? previewSamples() : []),
      ...(new URL(location.href).searchParams.has('sent-notices')
        ? ['review_requested', 'urgent', undefined].map((label, index) => ({
            id: `notice-${index}`,
            kind: 'tool_call' as const,
            status: 'COMPLETED' as const,
            payload: {
              toolName: 'notification-tool',
              toolPresentation: {
                kind: 'EXTENSION',
                name: 'sent_notification',
                data: {
                  ...(label ? { label, title: 'Review scope' } : {}),
                  message: `Branch ${index} <b>review</b>\n${'x'.repeat(72)}`
                }
              }
            }
          }))
        : []),
      ...(deliveryProbe
        ? (scene
            ? single
              ? reports.slice(0, 1)
              : reports
            : [
                ['reports/dashboard.html', 'Old dashboard'],
                ['notes.md', 'Notes'],
                ['src/index.ts', 'Code'],
                ['reports/dashboard.html', 'Dashboard'],
                ['charts/one.png', 'Chart'],
                ['other/one.png', 'Second chart'],
                ['slides.pptx', 'Slides']
              ]
          ).map(([path, title], i) => ({
            id: 'delivered-' + i,
            kind: 'tool_call' as const,
            status: 'COMPLETED' as const,
            payload: {
              toolPresentation: { kind: 'EXTENSION', name: 'file_delivery', data: { path, title } }
            }
          }))
        : []),
      ...(artifactProbe
        ? [
            {
              id: 'app-card',
              kind: 'tool_call' as const,
              status: 'COMPLETED' as const,
              payload: {
                toolName: 'app',
                toolPresentation: {
                  kind: 'EXTENSION',
                  name: 'mini_app_artifact',
                  data: {
                    appId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    snapshotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                    ...(artifactMode === 'extension'
                      ? { app: false, extension: true }
                      : { app: artifactMode !== 'widget', widget: true }),
                    name: 'Delivery probe'
                  }
                }
              }
            }
          ]
        : []),
      ...(listLayout ? listSamples : []),
      ...(new URL(location.href).searchParams.has('unified')
        ? detailSamples.map((item) => ({
            ...item,
            payload:
              item.kind === 'tool_call' && detailOutput.value
                ? {
                    ...item.payload,
                    output: detailOutput.value,
                    ...(item.id === 'read' && readAssociation
                      ? {
                          toolPresentation: {
                            kind: 'READ',
                            paths: [readPath],
                            ...(dropReadAssociation.value
                              ? {}
                              : {
                                  results: [
                                    {
                                      path: readPath,
                                      startLine: 3,
                                      endLine: longPreview ? 42 : 4,
                                      contentRange: {
                                        channel: 'TEXT',
                                        start: 0,
                                        end: detailOutput.value.blocks[0]?.text.length ?? 0
                                      }
                                    }
                                  ]
                                })
                          }
                        }
                      : {})
                  }
                : item.payload,
            processGroup: { id: 'process' }
          }))
        : []),
      ...(moreSkills.value
        ? ['mar-browser-use', 'mar-web-spec'].map((name, i) => ({
            id: `skill-extra-${i}`,
            kind: 'tool_call',
            status: i ? 'COMPLETED' : 'FAILED',
            processGroup: { id: 'process' },
            payload: {
              toolPresentation: {
                kind: 'SKILL',
                name,
                description: i ? 'Reloaded' : 'Browser tools'
              },
              ...(i ? {} : { errorMessage: 'Cannot load browser tools' })
            }
          }))
        : []),
      {
        id: 'reply',
        kind: 'assistant_message',
        status: running ? 'IN_PROGRESS' : 'COMPLETED',
        payload: {
          text: scene
            ? running
              ? '正在核对销售看板和预算表中的渠道数据…'
              : single
                ? '销售看板已做好，可以按月份和渠道筛选。'
                : '季度复盘材料已整理好。开会时用 PPT 汇报，查看渠道明细时可以切换到销售看板。' +
                  (mixed
                    ? '\n\n[查看销售看板](sales.html) · [下载原始素材包（ZIP）](assets.zip)'
                    : '')
            : 'The command finished.',
          format: 'markdown'
        }
      }
    ]
  }
]);
const turns = computed(() => {
  if (compactProbe) return compactTurns.value;
  if (scene === 'redelivery') {
    const first = regularTurns.value[0]!;
    const history: ConversationTurn[] = (redelivery.value ? [1, 2] : [1]).map((version) => ({
      ...first,
      id: 'turn-' + version,
      runId: 'run-' + version,
      completedAt: 1700000000000 + version,
      items: first.items.map((item) => ({ ...item, id: item.id + '-' + version }))
    }));
    if (changedPath.value)
      history.push({
        ...first,
        id: 'change',
        items: [
          {
            id: 'edit-' + changedPath.value,
            kind: 'file_change',
            status: 'COMPLETED',
            payload: { changes: [{ path: changedPath.value, change: 'MODIFIED' }] }
          }
        ]
      });
    return history;
  }
  if (!deliveryProbe || scene) return regularTurns.value;
  const turn = regularTurns.value[0]!;
  // The duplicate and its replacement belong to different segments of one reply.
  return [turn.items.slice(0, 4), turn.items.slice(4, -1), turn.items.slice(-1)].map(
    (items, i) => ({
      ...turn,
      turnId: turn.id,
      id: 'segment-' + i,
      ownerTurnStatus: turn.status,
      items
    })
  );
});
const empty: ConversationItem = {
  id: 'empty',
  kind: 'command_execution',
  status: 'COMPLETED',
  payload: {
    command: 'true',
    cwd: '',
    exitCode: 0,
    output: { blocks: [] },
    toolPresentation: {
      kind: 'EXECUTION',
      execution: {
        kind: 'SHELL'
      }
    }
  }
};
const failure: ConversationItem = {
  id: 'wait-b',
  kind: 'command_execution',
  status: 'FAILED',
  segmentId: 'segment-b',
  payload: {
    command: 'run_command_wait',
    cwd: null,
    outputPreview: '',
    exitCode: null,
    truncated: false,
    toolPresentation: {
      kind: 'EXECUTION',
      execution: {
        kind: 'CONTROL',
        toolName: 'run_command_wait',
        action: 'poll',
        targetId: 'p_fixture',
        source: { kind: 'SHELL', text: 'pnpm test --filter fixture', truncated: false },
        error: { code: 'NOT_FOUND', message: 'Wait failed' }
      }
    }
  }
};
const declined: ConversationItem = { ...empty, id: 'declined', status: 'DECLINED' };
async function copy(text: string, done: () => void) {
  if (lifecycleProbe) {
    pendingCopy.value = done;
    return;
  }
  copyError.value = false;
  try {
    if (failed.value) throw new Error('clipboard failed');
    await navigator.clipboard.writeText(text);
    copied.value = text;
    done();
  } catch {
    copyError.value = true;
  }
}
function finish() {
  command.value = {
    ...command.value,
    status: 'COMPLETED',
    payload: {
      command: 'printf test',
      cwd: '/fixture',
      exitCode: 0,
      output: {
        blocks: [{ channel: 'STDOUT', text: `${'x'.repeat(9996)}TAIL` }],
        truncation: new URL(location.href).searchParams.has('head') ? 'HEAD' : 'SOURCE'
      },
      toolPresentation: {
        kind: 'EXECUTION',
        execution: { kind: 'SHELL' }
      }
    }
  };
}
</script>

<template>
  <main class="fixture">
    <button
      v-if="compactProbe === 'live'"
      data-testid="finish-compact"
      @click="compactInstalled = true"
    >
      Finish compaction
    </button>
    <section v-if="spacingProbe" data-testid="spacing-probe">
      <ConversationToolDetail
        v-for="item in spacingSamples"
        :key="item.id"
        :data-testid="`spacing-${item.id}`"
        :item="item"
        @copy="copy"
      />
    </section>
    <section v-if="lifecycleProbe" data-testid="lifecycle-probe">
      <button data-testid="toggle-slot" @click="showLifecycleSlot = !showLifecycleSlot">
        Toggle slot
      </button>
      <button data-testid="unmount-detail" @click="lifecycleMounted = false">Unmount detail</button>
      <button
        data-testid="resolve-copy"
        @click="
          copyCompleted = true;
          pendingCopy?.();
        "
      >
        Resolve copy
      </button>
      <output data-testid="copy-pending">{{ Boolean(pendingCopy) }}</output>
      <output data-testid="copy-completed">{{ copyCompleted }}</output>
      <div data-testid="lifecycle-detail">
        <ConversationToolDetail
          v-if="lifecycleMounted"
          :item="lifecycleItem"
          @copy="(_text, done) => (pendingCopy = done)"
        >
          <template v-if="showLifecycleSlot" #default>
            <span data-testid="lifecycle-slot">Slot content</span>
          </template>
        </ConversationToolDetail>
      </div>
      <button data-testid="switch-locale" @click="localePreferenceService().setLocale('zh-CN')">
        Switch locale
      </button>
      <div data-testid="locale-detail">
        <ConversationToolDetail :item="localeItem" @copy="copy" />
      </div>
    </section>
    <section v-if="previewProbe" data-testid="preview-probe" class="mar-conversation-detail-body">
      <button data-testid="stretch-preview" @click="probeText = 'wrapped content '.repeat(800)">
        Stretch preview
      </button>
      <ConversationDetailPreview>
        <pre class="mar-conversation-detail-text">{{ probeText }}</pre>
        <a href="#fixture-source" data-testid="preview-link">Open fixture source</a>
      </ConversationDetailPreview>
    </section>
    <button v-if="detailLayout" data-testid="load-skills" @click="moreSkills = true">
      Load skills
    </button>
    <template v-if="scene === 'redelivery'">
      <button data-testid="other-change" @click="changedPath = '/fixture-other/todolist.png'">
        Change another image
      </button>
      <button data-testid="modify-absolute" @click="changedPath = '/fixture/todolist.png'">
        Change by absolute path
      </button>
      <button data-testid="modify" @click="changedPath = 'todolist.png'">Change image</button>
    </template>
    <button v-if="scene === 'redelivery'" data-testid="redeliver" @click="redelivery = true">
      Deliver again
    </button>
    <button v-if="performanceProbe" data-testid="switch-session" @click="sessionVersion++">
      Switch fixture session
    </button>
    <template v-if="integrated && outputUpdates">
      <button
        data-testid="stream-details"
        @click="
          detailOutput = { blocks: [{ channel: 'TEXT', text: '  live output\n\n  next line\n' }] }
        "
      >
        Stream output
      </button>
      <button
        data-testid="clear-read-association"
        @click="
          dropReadAssociation = true;
          detailOutput = { blocks: [{ channel: 'TEXT', text: 'unassociated replacement' }] };
        "
      >
        Replace without association
      </button>
      <button
        data-testid="finish-details"
        @click="
          detailOutput = {
            blocks: [{ channel: 'TEXT', text: '  authoritative tail\n' }],
            truncation: 'SOURCE'
          }
        "
      >
        Finish output
      </button>
    </template>
    <button v-if="groupPreviewProbe" data-testid="append-preview" @click="appended = true">
      Append calls
    </button>
    <output data-testid="copied">{{ copied }}</output>
    <output v-if="fileCards || listLayout || deliveryProbe" data-testid="opened-file">{{
      openedFile
    }}</output>
    <output v-if="fileCards" data-testid="opened-change">{{ openedChange }}</output>
    <ConversationTimeline
      v-if="integrated"
      :turns="turns"
      :runs="
        running
          ? [{ id: 'run', status: 'RUNNING' }]
          : compactProbe
            ? [{ id: 'compact-work-run', status: compactInstalled ? 'SUCCEEDED' : 'RUNNING' }]
            : []
      "
      :workspace-root="scene === 'redelivery' ? '/fixture' : undefined"
      :image-resource-url="deliveryProbe ? (path) => '/api/delivery/' + path : undefined"
      :loading="false"
      :initializing="false"
      :initial-render-version="0"
      :capture-render-anchor="() => () => {}"
      :image-attachments="() => []"
      :user-input-questions="() => []"
      :user-input-answer="() => ''"
      :user-input-submitted="() => false"
      :plan-continuation="undefined"
      :node-ready="false"
      :rewind-enabled="false"
      :rollback-enabled="false"
      :tool-change-enabled="fileCards"
      @open-file="(path, line, column, external) => (openedFile = JSON.stringify([path, external]))"
      @open-file-change="(entry) => (openedChange = entry.changeId ?? '')"
      @copy="copy"
    />
    <template v-else>
      <button data-testid="finish" @click="finish">Finish</button>
      <button data-testid="fail-copy" @click="failed = true">Fail copy</button>
      <output data-testid="copy-error">{{ copyError }}</output>
      <details data-testid="exec">
        <summary>Execution</summary>
        <ConversationToolDetail :item="command" @copy="copy" />
      </details>
      <details data-testid="empty">
        <summary>Empty execution</summary>
        <ConversationToolDetail :item="empty" @copy="copy" />
      </details>
      <details data-testid="generic">
        <summary>Generic tool</summary>
        <ConversationToolDetail :item="detailSamples[0]!" @copy="copy" />
      </details>
      <details data-testid="wait">
        <summary>Wait call</summary>
        <ConversationToolDetail :item="failure" @copy="copy" />
      </details>
      <details data-testid="declined">
        <summary>Declined call</summary>
        <ConversationToolDetail :item="declined" @copy="copy" />
      </details>
    </template>
  </main>
</template>

<style scoped>
.fixture {
  max-width: 720px;
  margin: auto;
}
.fixture > details {
  margin: 1rem 0;
}
output[data-testid='copied'] {
  display: none;
}
</style>
