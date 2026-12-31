import { NodeStream } from '@myagentroam/protocol/node-stream';
import * as objects from '../../src/service/workspace-direct-object-url-service.js';
import { MAX_BINARY_PREVIEW_BYTES } from '../../src/util/file-preview.js';
import { stubNodeRelay } from './support/node-relay.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeNodeRelayHandshake } from '@myagentroam/protocol/node-stream-wire';
import { computed, ref } from 'vue';
import type { ConversationTemplateSummary } from '@myagentroam/protocol';
import { createConversationFileDownloadService } from '../../src/service/conversation-file-download-service.js';
import { createConversationFileService } from '../../src/service/conversation-file-service.js';
import { createConversationFilePreviewService } from '../../src/service/conversation-file-preview-service.js';
import { listAvailableConversationTemplates } from '../../src/service/conversation-template-client.js';
import * as browserDownload from '../../src/service/workspace-direct-download-stream-service.js';
import { createWorkbenchNodeConnectionService } from '../../src/service/workbench-node-connection-service.js';
import { conversationsEnUS, conversationsZhCN } from '../../src/i18n/conversations.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';
import { conversationTitle } from '../../src/util/conversation-title.js';

const template: ConversationTemplateSummary = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Code Review',
  description: 'Review changes in an isolated conversation.',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 1
};

const conversationMessageKeys =
  'assistant assistantUnavailable setAssistant unsetAssistant unsetAssistantAction assistantSettings autoHandle saveSettings autoHandleDescription setAssistantConfirm replaceAssistantConfirm unsetAssistantConfirm switchTemplate templateSwitchTitle templateSwitchConfirmation templateOptionsFailed noSameNodeTemplates eyebrow title summary chooseTemplate chooseTemplateLabel chooseTemplateHint singleTemplatePreselected noTemplates noTemplateSelected temporaryTitle templatePlaceholder templateRequired explicitConfirmation create start created createFailed loadFailed createdTitle createdHint capacityUnavailable sandboxUnavailable nodeUnavailable newChatInProject emptyTitle projectTargetUnavailable projectFallback projectTargetPending projectTargetChooseAgain historyList projectsTitle ungroupedTitle newProject createProject projectName projectNamePrompt projectNameRequired projectNameTooLong projectRow projectMoreActions noProjects pinProject unpinProject projectMemory projectMemoryTitle renameProject deleteProjectAction deleteProjectTitle deleteProjectConfirmation deleteProject projectDeleted moveToProject moveToUngrouped movedToProject historyTitle closeHistory hostNode offline searchHistory noHistoryMatches noHistory historyTemplateNode refreshHistory loadMore noConversationSelected selectConversationHint loadingConversation filesTitle closeFiles filesAvailableAfterCreate noFiles filesDropHint filesDropNow filesUploaded fileUploadFailed refreshFiles folderDelete folderDeleteNamed folderDeleteTitle folderDeleteConfirmation folderDeleted folderDeleteStopped fileDelete fileDeleteNamed fileDeleteTitle fileDeleteConfirmation fileDeleted fileNotFound fileConflict expandFileDirectory collapseFileDirectory statusACTIVE moreActions editTitle titlePrompt titlePlaceholder titleRequired titleTooLong titleUpdated pin unpin pinned unpinned pinnedLabel unreadLabel deleteNamed deleteTitle deleteConfirmation delete cancel deleted watchExpired watchFailed projectChatPlaceholder messagePlaceholder sending running addAttachment confirmDroppedAttachmentsTitle confirmDroppedAttachments confirmUpload attachmentLimit folderAttachmentUnsupported attachmentTooLarge attachmentInvalidName attachmentConflict quotaExceeded storageFull fileProjectionFailed uploadProgress uploaded uploadAfterCreate firstMessagePaused firstMessageDisposed firstMessageWatchRequired attachmentUploadPaused retryAttachment retryAttachmentNamed removeAttachment personalModels organizationModels model modelUnavailable modelOptionsRetry loadedTemplateNamed send stop stopWithEsc runActive replaceCurrentUnsupported forkTitle fork forkBefore forkAfter sessionForkMarker forkMarker rollbackTitle rollbackConfirmation rollback rollbackTargetInvalid upgradeFailed operationFailed copied notFound stateInvalid responseInvalid filePreview previewTruncated previewUnavailable download mobilePanels mobileHistory mobileConversation mobileFiles'.split(
    ' '
  );

const originalLocale = localePreferenceService().locale.value;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localePreferenceService().setLocale(originalLocale);
});

describe('Public Hosted Conversation Boundaries', () => {
  it('Read only strictly public summaries from the public template directory', async () => {
    const requests: Array<{ path: string; init: RequestInit | undefined }> = [];

    const result = await listAvailableConversationTemplates(
      async (path: string, init?: RequestInit) => {
        requests.push({ path, init });
        return { templates: [template] } as never;
      }
    );

    expect(result).toEqual([template]);
    expect(requests).toEqual([{ path: '/api/conversation-templates', init: undefined }]);
  });

  it('Reject unknown top-level fields in the template directory response', async () => {
    await expect(
      listAvailableConversationTemplates(
        async () =>
          ({
            templates: [template],
            nextCursor: 'private-server-state'
          }) as never
      )
    ).rejects.toThrow('CONVERSATION_TEMPLATE_RESPONSE_INVALID');
  });

  it('Reject a template response whose templates field is not an array', async () => {
    await expect(
      listAvailableConversationTemplates(async () => ({ templates: template }) as never)
    ).rejects.toThrow('CONVERSATION_TEMPLATE_RESPONSE_INVALID');
  });

  it('Reject template summaries that expose draft fields', async () => {
    await expect(
      listAvailableConversationTemplates(
        async () =>
          ({
            templates: [{ ...template, draftRevision: 7 }]
          }) as never
      )
    ).rejects.toThrow('CONVERSATION_TEMPLATE_RESPONSE_INVALID');
  });

  it('Preserve template-directory request errors unchanged', async () => {
    const requestError = new Error('REQUEST_FAILED_503');

    await expect(
      listAvailableConversationTemplates(async () => {
        throw requestError;
      })
    ).rejects.toBe(requestError);
  });

  it('Isolate directory requests and results for different callers', async () => {
    const firstTemplate = { ...template, id: 'template-first' };
    const secondTemplate = { ...template, id: 'template-second', nodeId: 'node-second' };
    const firstRequests: string[] = [];
    const secondRequests: string[] = [];

    const [first, second] = await Promise.all([
      listAvailableConversationTemplates(async (path: string) => {
        firstRequests.push(path);
        return { templates: [firstTemplate] } as never;
      }),
      listAvailableConversationTemplates(async (path: string) => {
        secondRequests.push(path);
        return { templates: [secondTemplate] } as never;
      })
    ]);

    expect(first).toEqual([firstTemplate]);
    expect(second).toEqual([secondTemplate]);
    expect(firstRequests).toEqual(['/api/conversation-templates']);
    expect(secondRequests).toEqual(['/api/conversation-templates']);
  });

  it.each(['growth', 'shrink', 'empty', 'over budget'])(
    'bounds binary previews by received bytes rather than the previous length: %s',
    async (change) => {
      const over = change === 'over budget';
      const chunks = over
        ? [new Uint8Array(MAX_BINARY_PREVIEW_BYTES), Uint8Array.of(4)]
        : change === 'empty'
          ? []
          : [Uint8Array.of(1), Uint8Array.of(2, 3)];
      const stream = new NodeStream(
        1,
        async () => {},
        () => {}
      );
      vi.spyOn(stream, Symbol.asyncIterator).mockImplementation(async function* () {
        yield* chunks;
      });
      vi.spyOn(stream, 'endWrite').mockResolvedValue(undefined);
      vi.spyOn(stream, 'close').mockImplementation(() => {});
      const downloads = createConversationFileDownloadService({
        http: { request: vi.fn() },
        openStream: async () => stream
      });
      const write = vi.fn();
      const abort = vi.fn(async () => {});
      vi.spyOn(objects, 'readWorkspaceFileObjectUrl').mockImplementation(
        async (_name, _signal, download) => {
          await download({ write, async close() {}, abort });
          return 'blob:preview';
        }
      );
      const file = {
        id: 'document',
        displayName: 'doc.pdf',
        relativePath: 'doc.pdf',
        conversationId: 'conversation',
        category: 'FILE',
        mimeType: 'application/pdf',
        createdAt: 1,
        updatedAt: 2,
        size: change === 'shrink' ? 9 : 1,
        logicalPath: '/tmp/doc.pdf'
      } as const;
      const signal = new AbortController().signal;
      expect(
        await downloads.objectUrl('node', { ...file, size: MAX_BINARY_PREVIEW_BYTES + 1 }, signal)
      ).toEqual({ size: MAX_BINARY_PREVIEW_BYTES + 1, url: undefined });
      const result = downloads.objectUrl('node', file, signal);
      if (over) {
        await expect(result).rejects.toThrow('CONVERSATION_FILE_TOO_LARGE');
        expect(abort).toHaveBeenCalledOnce();
        expect(stream.close).toHaveBeenCalledOnce();
      } else {
        const preview = createConversationFilePreviewService({
          source: {
            selectedConversationId: ref(file.conversationId),
            readFile: vi.fn(),
            downloadFile: vi.fn(),
            contentUrl: vi.fn(),
            previewObjectUrl: () => result
          }
        });
        await preview.openFile(file);
        expect(preview.contentUrl.value).toBe('blob:preview');
        expect(preview.content.value?.size).toBe(change === 'empty' ? 0 : 3);
        preview.dispose();
      }
      const expected = over ? chunks.slice(0, 1) : chunks;
      expect(write).toHaveBeenCalledTimes(expected.length);
      expected.forEach((chunk, index) => expect(write.mock.calls[index]![0]).toBe(chunk));
    }
  );

  it.each([undefined, '/tmp/a b.png'])(
    'downloads the current Hosted file using fresh metadata: %s',
    async (logicalPath) => {
      const root =
        '/api/nodes/node-1/conversations/conversation-hosted-1/files' +
        (logicalPath ? '' : '/file-hosted-1');
      const query = logicalPath ? '?path=%2Ftmp%2Fa+b.png' : '';
      const file = {
        ...(logicalPath ? { logicalPath } : {}),
        id: 'file-hosted-1',
        conversationId: 'conversation-hosted-1',
        category: 'OUTPUT',
        relativePath: 'reports/result.png',
        displayName: 'result.png',
        mimeType: 'image/png',
        size: 9,
        source: 'AGENT',
        createdAt: 1,
        updatedAt: 2
      } as const;
      const payload = Uint8Array.of(17, 23, 41);
      const requests: Array<{ path: string; init?: RequestInit }> = [];
      const request = async (path: string, init?: RequestInit) => {
        requests.push(init === undefined ? { path } : { path, init });
        if (path.endsWith('/metadata' + query)) return { ...file, size: payload.byteLength };
        if (path.endsWith('/stream-ticket')) return { ticket: 'conversation-ticket' };
        throw new Error('UNEXPECTED_REQUEST');
      };
      const sockets = stubNodeRelay(payload);
      const http = {
        request: async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T
      };
      const connections = createWorkbenchNodeConnectionService({ http });
      const downloads = createConversationFileDownloadService({
        http,
        openStream: connections.openStream
      });
      const files = createConversationFileService({
        request: http.request,
        downloads,
        requireContext: () => ({ nodeId: 'node-1', conversationId: file.conversationId }),
        requireWriteContext: () => {
          throw new Error('UNEXPECTED_WRITE');
        },
        sendUploadBody: vi.fn(),
        removeFile: vi.fn(),
        acceptFile: vi.fn()
      });
      const preview = createConversationFilePreviewService({
        source: { ...files, selectedConversationId: ref(file.conversationId) }
      });
      const received: number[] = [];
      vi.spyOn(browserDownload, 'downloadWorkspaceFileToBrowser').mockImplementation(
        async (input) => {
          expect(input.fileName).toBe(logicalPath ? 'a b.png' : file.displayName);
          expect(input.size).toBe(payload.byteLength);
          await input.download({
            async write(bytes) {
              received.push(...bytes);
            },
            async close() {},
            async abort() {}
          });
          return 'COMPLETED';
        }
      );

      let settled = Promise.resolve();
      try {
        await preview.openFile(file);
        expect(preview.contentUrl.value).toBe(root + '/content' + query);
        const operation = preview.download();
        settled = operation.then(
          () => undefined,
          () => undefined
        );
        await vi.waitFor(() => expect(sockets).toHaveLength(1));
        sockets[0]!.inbound(encodeNodeRelayHandshake({ type: 'RELAY_READY' }));
        await operation;
      } finally {
        preview.dispose();
        connections.reset();
        await settled;
      }

      expect(requests.map(({ path }) => path)).toEqual([
        root + '/metadata' + query,
        root + '/stream-ticket'
      ]);
      expect(requests[0]!.init?.signal).toBeInstanceOf(AbortSignal);
      expect(requests.at(-1)!.init?.method).toBe('POST');
      expect(JSON.parse(String(requests.at(-1)!.init?.body))).toEqual({
        ...(logicalPath ? { path: logicalPath } : {})
      });
      expect(sockets[0]!.kinds).toEqual(['conversation-file-download']);
      expect(sockets[0]!.opened).toEqual(['conversation-ticket']);
      expect(received).toEqual([...payload]);
    }
  );

  it('Keep bilingual public message keys, placeholders, and composition fields aligned', () => {
    expect(commonMessages['en-US'].generated.composerToolbar).toMatchObject({
      enterToSendCtrlEnterToSteer: '{send} to send · {steer} to steer',
      enterToSendShiftAltEnterFor: '{send} to send · Shift/Alt + Enter for a new line'
    });
    expect(commonMessages['zh-CN'].generated.composerToolbar).toMatchObject({
      enterToSendCtrlEnterToSteer: '{send} 发送 · {steer} 插入消息',
      enterToSendShiftAltEnterFor: '{send} 发送 · Shift/Alt + Enter 换行'
    });
    expect(conversationsEnUS.conversations.replaceCurrentUnsupported).toBe(
      'This host does not support steering an in-progress task.'
    );
    expect(Object.keys(conversationsEnUS.conversations)).toEqual(
      expect.arrayContaining(conversationMessageKeys)
    );
    expect(Object.keys(conversationsZhCN.conversations)).toEqual(
      expect.arrayContaining(conversationMessageKeys)
    );
    expect(commonMessages['en-US'].common).toMatchObject({ cancel: 'Cancel', save: 'Save' });
    expect(commonMessages['zh-CN'].common).toMatchObject({
      cancel: '取消',
      save: '保存'
    });
    expect(commonMessages['en-US'].workbench.sending).toBe('Sending…');
    expect(commonMessages['zh-CN'].workbench.sending).toBe('发送中…');
    expect(commonMessages['en-US'].presentation.lastActivity).toBe('Last activity: {value}');

    const english = messageLeaves(conversationsEnUS);
    const chinese = messageLeaves(conversationsZhCN);
    expect([...english.keys()].sort()).toEqual([...chinese.keys()].sort());
    for (const [path, englishMessage] of english) {
      const chineseMessage = chinese.get(path);
      expect(chineseMessage, path).toBeTypeOf('string');
      expect(placeholders(englishMessage)).toEqual(placeholders(chineseMessage!));
    }
    for (const [locale, leaves] of [
      ['en-US', english],
      ['zh-CN', chinese]
    ] as const) {
      for (const [path, value] of leaves) {
        expect(
          path
            .split('.')
            .reduce<unknown>(
              (part, key) => (part as Record<string, unknown>)[key],
              commonMessages[locale]
            ),
          path
        ).toBe(value);
      }
    }
  });

  it('Localize the default title reactively while keeping custom titles unchanged', () => {
    const defaultTitle = { title: 'New conversation', titleSource: 'DEFAULT' } as const;
    const customTitle = { title: 'Release review', titleSource: 'CUSTOM' } as const;
    const displayedTitle = computed(() => conversationTitle(defaultTitle));

    localePreferenceService().setLocale('en-US');
    expect(displayedTitle.value).toBe('New conversation');
    expect(conversationTitle(customTitle)).toBe('Release review');

    localePreferenceService().setLocale('zh-CN');
    expect(displayedTitle.value).toBe(conversationsZhCN.conversations.temporaryTitle);
    expect(conversationTitle(customTitle)).toBe('Release review');
  });
});

function messageLeaves(value: Record<string, unknown>, prefix = ''): ReadonlyMap<string, string> {
  const leaves = new Map<string, string>();
  for (const [key, child] of Object.entries(value)) {
    const path = prefix.length === 0 ? key : `${prefix}.${key}`;
    if (typeof child === 'string') {
      leaves.set(path, child);
      continue;
    }
    if (typeof child !== 'object' || child === null || Array.isArray(child))
      throw new Error(`Invalid locale message at ${path}`);
    for (const [nestedPath, message] of messageLeaves(child as Record<string, unknown>, path))
      leaves.set(nestedPath, message);
  }
  return leaves;
}

function placeholders(message: string): readonly string[] {
  return [...message.matchAll(/\{([^{}]+)\}/gu)].map((match) => match[1]!).sort();
}
