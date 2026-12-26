import {
  session,
  workspace,
  pendingRequestHarness,
  acceptedResult
} from './support/session-message-fixture.js';
import {
  parseComposerTags,
  composerVisibleText,
  type ComposerReference
} from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { ComposerAttachment } from '../../src/model/workbench.js';
import { ApiError, apiErrorFromResponse } from '../../src/util/api-error.js';
import { translate } from '../../src/service/locale-preference-service.js';
import { createSessionDraftService } from '../../src/service/session-draft-service.js';

describe('Workbench Message Submission Status', () => {
  it('Keeps the draft and shows only the sending state for an existing session while HTTP is pending', async () => {
    const harness = pendingRequestHarness();

    const sending = harness.service.send();

    expect(harness.submission.pending.value).toBe(true);
    expect(harness.appendUserMessage).not.toHaveBeenCalled();
    expect(harness.appendActiveRun).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.inputValue.value).toBe('');
    expect(harness.consumeAttachments).toHaveBeenCalledWith([]);
  });
  it('Scrolls immediately when a valid message starts submitting and recalibrates after the authoritative projection', async () => {
    const harness = pendingRequestHarness();

    const sending = harness.service.send();

    expect(harness.scrollToLatest).toHaveBeenCalledOnce();
    expect(harness.scrollToLatestAfterLayout).not.toHaveBeenCalled();
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.scrollToLatestAfterLayout).toHaveBeenCalledOnce();
  });
  it('projects a delayed receipt without reclaiming the viewport after an upward gesture', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.send();
    expect(harness.scrollToLatest).toHaveBeenCalledOnce();
    harness.following.value = false;
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.openRun).toHaveBeenCalledOnce();
    expect(harness.scrollToLatestAfterLayout).not.toHaveBeenCalled();
  });
  it('Does not scroll invalid messages or let a late response from a previous session recalibrate the current one', async () => {
    const invalid = pendingRequestHarness();
    invalid.inputValue.value = '   ';

    await invalid.service.send();

    expect(invalid.scrollToLatest).not.toHaveBeenCalled();
    expect(invalid.scrollToLatestAfterLayout).not.toHaveBeenCalled();

    const switched = pendingRequestHarness();
    const sending = switched.service.send();
    switched.selectedSessionId.value = 'session-2';
    switched.resolveRequest(acceptedResult);
    await sending;

    expect(switched.scrollToLatest).toHaveBeenCalledOnce();
    expect(switched.scrollToLatestAfterLayout).not.toHaveBeenCalled();
    expect(switched.beginSessionWatch).not.toHaveBeenCalled();
  });
  it('Ignores a legacy HTTP Turn after the first message creates a session', async () => {
    const harness = pendingRequestHarness({ draft: true });

    const sending = harness.service.send();
    await Promise.resolve();

    expect(harness.appendUserMessage).not.toHaveBeenCalled();
    expect(harness.appendActiveRun).not.toHaveBeenCalled();
    expect(harness.acceptConversationTurn).not.toHaveBeenCalled();
    const turn = {
      id: 'turn-created',
      sessionId: 'session-created',
      runId: 'run-1',
      status: 'RUNNING',
      startedAt: null,
      completedAt: null,
      items: []
    };
    harness.resolveRequest({
      ...acceptedResult,
      session: { ...session, id: 'session-created' },
      run: { ...acceptedResult.run, sessionId: 'session-created' },
      turn
    });
    await sending;
    expect(harness.acceptConversationTurn).not.toHaveBeenCalled();
    expect(harness.beginSessionWatch).toHaveBeenCalledWith('session-created');
  });
  it('Does not start a Watch for a session that was switched away from before the draft send returned', async () => {
    const harness = pendingRequestHarness({ draft: true });

    const sending = harness.service.send();
    await Promise.resolve();
    harness.selectedSessionId.value = 'session-2';
    harness.resolveRequest({
      ...acceptedResult,
      session: { ...session, id: 'session-created' },
      run: { ...acceptedResult.run, sessionId: 'session-created' }
    });
    await sending;

    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
  });
  it('Does not project a FIFO queue item before a normal send finishes while another Run is active', async () => {
    const harness = pendingRequestHarness({ busy: true });

    const sending = harness.service.send();

    expect(harness.appendQueueItem).not.toHaveBeenCalled();
    expect(harness.appendUserMessage).not.toHaveBeenCalled();
    expect(harness.appendActiveRun).not.toHaveBeenCalled();
    harness.resolveRequest({ ...acceptedResult, delivery: 'QUEUED' });
    await sending;
  });
  it('Keeps the existing Session Watch after accepted queued and idle deliveries', async () => {
    const harness = pendingRequestHarness({ busy: true });

    const sending = harness.service.send();
    harness.resolveRequest({ ...acceptedResult, delivery: 'QUEUED' });
    await sending;

    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
    for (const delivery of [undefined, 'STARTED']) {
      const idle = pendingRequestHarness();
      const idleSending = idle.service.send();
      idle.resolveRequest({ ...acceptedResult, delivery });
      await idleSending;
      expect(idle.beginSessionWatch).not.toHaveBeenCalled();
      expect(idle.openRun).toHaveBeenCalledWith(acceptedResult.run.id);
    }
  });
  it('settles an acknowledged queued retry without a Run after the queue was paused', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.sendFromComposer();
    harness.resolveRequest({
      session,
      delivery: 'QUEUED',
      queueItemId: 'queued-1',
      idempotent: true
    });
    await sending;

    expect(harness.notice).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('');
    expect(harness.recordComposerSend).toHaveBeenCalledOnce();
    expect(harness.consumeAttachments).toHaveBeenCalledOnce();
    expect(harness.submission.pending.value).toBe(false);
    expect(harness.runs.value).toEqual([]);
    expect(harness.openRun).not.toHaveBeenCalled();
    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
  });
  it('settles a background identity handoff without replaying a Run when the cache already knows the destination', async () => {
    const migrateSessionCache = vi.fn(() => true);
    const harness = pendingRequestHarness({ migrateSessionCache });
    const sending = harness.service.sendFromComposer();
    harness.selectedWorkspaceId.value = 'other-workspace';
    const destination = { ...session, id: 'native-session', externalSessionId: 'native-session' };
    harness.resolveRequest({
      ...acceptedResult,
      session: destination,
      run: { ...acceptedResult.run, sessionId: destination.id }
    });
    await sending;

    expect(migrateSessionCache).toHaveBeenCalledExactlyOnceWith(
      'node-1',
      session.workspaceId,
      session.id,
      destination.id,
      destination
    );
    expect(harness.cacheRun).not.toHaveBeenCalled();
    expect(harness.openRun).not.toHaveBeenCalled();
    expect(harness.recordComposerSend).toHaveBeenCalledOnce();
  });
  it.each([
    { delivery: 'ACCEPTED' },
    { delivery: 'QUEUED' },
    { delivery: 'STARTED', queueItemId: 'promoted-queue-item' }
  ])(
    'Settles input without projecting the previous Run carried by the receipt (%j)',
    async (disposition) => {
      const harness = pendingRequestHarness({ busy: true });
      const runsBefore = harness.runs.value;

      const sending = harness.service.send('REPLACE_CURRENT');

      expect(harness.appendUserMessage).not.toHaveBeenCalled();
      expect(harness.appendActiveRun).not.toHaveBeenCalled();
      expect(harness.appendQueueItem).not.toHaveBeenCalled();
      harness.resolveRequest({ ...acceptedResult, ...disposition });
      await sending;
      expect(harness.runs.value).toBe(runsBefore);
      expect(harness.openRun).not.toHaveBeenCalled();
      expect(harness.beginSessionWatch).not.toHaveBeenCalled();
    }
  );
  it('Preserves input when sending fails without rolling back business projections', async () => {
    const harness = pendingRequestHarness();
    const error = new Error('REQUEST_FAILED');

    const sending = harness.service.send();
    harness.rejectRequest(error);
    await sending;

    expect(harness.removeUserMessage).not.toHaveBeenCalled();
    expect(harness.removeActiveRun).not.toHaveBeenCalled();
    expect(harness.removeQueueItem).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.notice).toHaveBeenCalledWith(
      expect.stringContaining('REQUEST_FAILED'),
      'error',
      error
    );
  });
  it('submits only the attachment ID without inline content for a Composer attachment', async () => {
    const harness = pendingRequestHarness();
    harness.attachments.value = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        file: { name: 'notes.pdf', type: 'application/pdf', size: 3 } as File,
        previewUrl: null,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        uploadId: 'upload-1',
        receivedBytes: 3,
        status: 'COMPLETED'
      }
    ];

    const sending = harness.service.send();
    const body = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));

    expect(body.attachmentIds).toEqual(['00000000-0000-4000-8000-000000000001']);
    expect(body.attachments).toBeUndefined();
    expect(body.computerUse).toBe(false);
    harness.resolveRequest(acceptedResult);
    await sending;
  });
  it.each([
    { prompt: '', name: 'notes.pdf', title: undefined },
    { prompt: '  \n  ', name: 'pasted-text.txt', title: undefined },
    { prompt: '  Explain\nthis attachment  ', name: 'notes.txt', title: 'Explain this attachment' }
  ])(
    'starts a new session with $name and prompt "$prompt" without an empty title',
    async (input) => {
      const harness = pendingRequestHarness({ draft: true });
      harness.inputValue.value = input.prompt;
      harness.attachments.value = [
        {
          id: '00000000-0000-4000-8000-000000000001',
          file: { name: input.name, type: 'text/plain', size: 3 } as File,
          previewUrl: null,
          nodeId: 'node-1',
          workspaceId: workspace.id,
          receivedBytes: 3,
          status: 'COMPLETED'
        }
      ];
      const sending = harness.service.send();
      try {
        await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1));
        const [url, init] = harness.request.mock.calls[0]!;
        const body = JSON.parse(String(init?.body));
        expect(url).toBe('/api/agent-sessions/start');
        expect(body.content).toBe(input.prompt.trim());
        expect(body.attachmentIds).toEqual(['00000000-0000-4000-8000-000000000001']);
        if (input.title === undefined) expect(body).not.toHaveProperty('title');
        else expect(body.title).toBe(input.title);
      } finally {
        harness.resolveRequest(acceptedResult);
        await sending;
      }
      expect(harness.attachments.value).toEqual([]);
      expect(harness.notice).not.toHaveBeenCalled();
    }
  );
  it('settles the captured draft, not the newly selected session, after a delayed start', async () => {
    const draft = {
      input: ref('Immediate Message'),
      skillTokens: ref<readonly import('../../src/model/workbench.js').ComposerSkillToken[]>([]),
      persist: vi.fn(),
      createdSession: vi.fn()
    };
    const harness = pendingRequestHarness({ draft: true, captureDraft: () => draft });
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.selectedSessionId.value = 'other-session';
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(draft.createdSession).toHaveBeenCalledWith(acceptedResult.session);
    expect(draft.input.value).toBe('');
    expect(draft.persist).toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
  });
  it.each([
    ['success', 'New input after switching'],
    ['failure', 'New input after switching'],
    ['success', 'Immediate Message '],
    ['success', ' Immediate Message'],
    ['success', 'Immediate Message\n']
  ] as const)(
    'preserves newer Pane input after switching sessions during a delayed %s: %j',
    async (outcome, newerInput) => {
      const target = ref({
        kind: 'session' as const,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        sessionId: session.id
      });
      const drafts = createSessionDraftService({
        target,
        storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
      });
      const main = drafts.bindTarget(target);
      const aside = drafts.bindTarget(target, 'aside');
      main.input.value = 'Immediate Message';
      aside.input.value = 'Aside input';
      const harness = pendingRequestHarness({ captureDraft: () => main.slot.value });
      const sending = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      target.value = { ...target.value, sessionId: 'another-session' };
      harness.selectedSessionId.value = 'another-session';
      expect(main.input.value).toBe('Immediate Message');
      main.input.value = newerInput;
      if (outcome === 'success') harness.resolveRequest(acceptedResult);
      else harness.rejectRequest(new ApiError('RUN_EXECUTION_NOT_FOUND', 'Execution not found'));
      await sending;
      expect(main.input.value).toBe(newerInput);
      expect(aside.input.value).toBe('Aside input');
    }
  );
  it.each(['success', 'failure'] as const)(
    'does not send another Session’s reply quote or settle it after a late %s',
    async (outcome) => {
      const a = {
        kind: 'session' as const,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        sessionId: session.id
      };
      const b = { ...a, sessionId: 'session-b' };
      const target = ref(a);
      const drafts = createSessionDraftService({
        target,
        storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
      });
      const aQuote: ComposerReference = {
        type: 'quote',
        source: 'assistant',
        id: 'quote-a',
        messageId: 'reply-a',
        label: 'Reply excerpt',
        text: 'Excerpt from A'
      };
      const bQuote = { ...aQuote, id: 'quote-b', messageId: 'reply-b', text: 'Excerpt from B' };
      drafts.references.value = [aQuote];
      target.value = b;
      const harnessB = pendingRequestHarness({ captureDraft: () => drafts.slot.value });
      const sessionB = { ...session, id: b.sessionId };
      harnessB.sessions.value = [sessionB];
      harnessB.selectedSessionId.value = b.sessionId;
      drafts.input.value = 'For B only';
      const sendingB = harnessB.service.send();
      await vi.waitFor(() => expect(harnessB.request).toHaveBeenCalledOnce());
      expect(JSON.parse(String(harnessB.request.mock.calls[0]?.[1]?.body))).toMatchObject({
        content: 'For B only'
      });
      harnessB.resolveRequest({
        ...acceptedResult,
        session: sessionB,
        run: { ...acceptedResult.run, sessionId: b.sessionId }
      });
      await sendingB;
      expect(drafts.input.value).toBe('');

      target.value = a;
      const harness = pendingRequestHarness({ captureDraft: () => drafts.slot.value });
      const sendingA = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      expect(JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body)).content).toContain(
        'Excerpt from A'
      );
      target.value = b;
      harness.selectedSessionId.value = b.sessionId;
      drafts.references.value = [bQuote];
      if (outcome === 'success') harness.resolveRequest(acceptedResult);
      else harness.rejectRequest(new ApiError('RUN_EXECUTION_NOT_FOUND', 'Execution not found'));
      await sendingA;
      expect(drafts.references.value).toEqual([bQuote]);
      target.value = a;
      expect(drafts.references.value).toEqual(outcome === 'success' ? [] : [aQuote]);
    }
  );
  it.each(
    (['close', 'evict', 'reopen', 'failure', 'delete', 'sign-out'] as const).flatMap((scenario) =>
      (['main', 'aside'] as const).map((pane) => ({ scenario, pane }))
    )
  )(
    'settles the durable captured $pane message after Workspace $scenario without reviving old input',
    async ({ scenario, pane }) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
        get length() {
          return values.size;
        },
        key: (index: number) => [...values.keys()][index] ?? null
      };
      const target = {
        kind: 'session' as const,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        sessionId: session.id
      };
      const drafts = createSessionDraftService({ target: ref(undefined), storage });
      const original = drafts.forTarget(target, pane);
      original.input.value = 'Immediate Message';
      const reply: ComposerReference = {
        type: 'quote',
        source: 'assistant',
        id: 'pending-quote',
        label: 'Reply excerpt',
        messageId: 'reply',
        text: 'Pending reply excerpt'
      };
      original.references.value = [reply];
      const sibling = pane === 'main' ? 'aside' : 'main';
      const aside = drafts.forTarget(target, sibling);
      aside.input.value = 'Aside input';
      const siblingReply = { ...reply, id: 'sibling-quote', text: 'Sibling reply excerpt' };
      aside.references.value = [siblingReply];
      const other = { ...target, nodeId: 'other-node' };
      drafts.forTarget(other).input.value = 'Other host input';
      drafts.forTarget(other).persist();
      const harness = pendingRequestHarness({ captureDraft: () => original });
      const sending = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      if (scenario === 'evict')
        for (let index = 0; index < 65; index++)
          drafts.forTarget({ ...target, workspaceId: `evict-${index}` });
      else drafts.releaseWorkspace(target.nodeId, target.workspaceId);
      const composerKey =
        pane === 'main'
          ? `mar.workbench.draft.node-1.${workspace.id}`
          : `mar.workbench.aside-draft.${JSON.stringify([target.nodeId, target.workspaceId])}`;
      expect(JSON.parse(storage.getItem(composerKey)!).input).toBe('Immediate Message');
      if (scenario === 'reopen') {
        drafts.forTarget(target, pane).input.value = 'New input';
        drafts.forTarget(target, pane).persist();
      } else if (scenario === 'delete')
        drafts.releaseSession(target.nodeId, target.workspaceId, target.sessionId);
      else if (scenario === 'sign-out') drafts.clear();
      if (scenario === 'failure') harness.rejectRequest(new Error('request failed'));
      else harness.resolveRequest(acceptedResult);
      await sending;
      const restored = createSessionDraftService({ target: ref(target), storage });
      const expected =
        scenario === 'reopen'
          ? 'New input'
          : scenario === 'failure' || scenario === 'delete'
            ? 'Immediate Message'
            : '';
      expect(restored.forTarget(target, pane).input.value).toBe(expected);
      expect(drafts.forTarget(target, pane).input.value).toBe(expected);
      const expectedReferences = scenario === 'reopen' || scenario === 'failure' ? [reply] : [];
      expect(restored.forTarget(target, pane).references.value).toEqual(expectedReferences);
      expect(drafts.forTarget(target, pane).references.value).toEqual(expectedReferences);
      expect(restored.forTarget(target, sibling).input.value).toBe(
        scenario === 'sign-out' ? '' : 'Aside input'
      );
      expect(restored.forTarget(target, sibling).references.value).toEqual(
        scenario === 'sign-out' || scenario === 'delete' ? [] : [siblingReply]
      );
      expect(restored.forTarget(other).input.value).toBe(
        scenario === 'sign-out' ? '' : 'Other host input'
      );
      // A stale slot never gains arbitrary write access from its former submission.
      original.input.value = 'stale mutation';
      expect(original.persist()).toBe(false);
      expect(
        createSessionDraftService({ target: ref(target), storage }).forTarget(target, pane).input
          .value
      ).toBe(expected);
    }
  );
  it('blocks sending while an attachment is still uploading with a warning', async () => {
    const harness = pendingRequestHarness({ attachmentsPending: true });

    await harness.service.send();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.notice).toHaveBeenCalledWith(
      translate(
        'generated.workbenchSessionMessageService.attachmentsAreStillUploadingOrFailedWait'
      ),
      'warning'
    );
  });
  it('settles sent attachments after editing and sends the next message without stale IDs', async () => {
    const harness = pendingRequestHarness();
    const sent: ComposerAttachment = {
      id: 'sent-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'image.png', size: 3, type: 'image/png' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    const added = { ...sent, id: 'next-file' };
    harness.attachments.value = [sent];
    const first = harness.service.send();
    expect(harness.retainAttachments).toHaveBeenCalledWith([sent]);
    expect(harness.releaseAttachments).not.toHaveBeenCalled();
    harness.inputValue.value = 'Next message';
    harness.attachments.value = [sent, added];
    harness.resolveRequest(acceptedResult);
    await first;
    expect(harness.releaseAttachments).toHaveBeenCalledTimes(1);
    expect(harness.inputValue.value).toBe('Next message');
    expect(harness.attachments.value).toEqual([added]);
    await harness.service.send();
    const next = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(next.content).toBe('Next message');
    expect(next.attachmentIds).toEqual(['next-file']);
  });
  it.each(['node', 'workspace'])(
    'does not clear an identical draft on another %s after success',
    async (target) => {
      const submitted = ref('Immediate Message');
      const harness = pendingRequestHarness({
        captureDraft: () => ({ input: submitted, skillTokens: ref([]), persist: () => {} })
      });
      const sending = harness.service.send();
      if (target === 'node') harness.selectedNodeId.value = 'node-2';
      else harness.selectedWorkspaceId.value = 'workspace-2';
      harness.resolveRequest(acceptedResult);
      await sending;
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(submitted.value).toBe('');
    }
  );
  it('clears submitted text even when a new attachment was added during submission', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.send();
    const added: ComposerAttachment = {
      id: 'next-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'note.txt', size: 3, type: 'text/plain' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    harness.attachments.value = [added];
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.inputValue.value).toBe('');
    expect(harness.attachments.value).toEqual([added]);
  });
  it('Preserves attachments and retries with a new message ID after an explicit send failure', async () => {
    const harness = pendingRequestHarness({ busy: true });
    harness.attachments.value = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        file: { name: 'notes.pdf', type: 'application/pdf', size: 3 } as File,
        previewUrl: null,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        uploadId: 'upload-1',
        receivedBytes: 3,
        status: 'COMPLETED'
      }
    ];

    const first = harness.service.send('REPLACE_CURRENT');
    const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    harness.rejectRequest(
      new ApiError('RUN_EXECUTION_NOT_FOUND', 'The current execution was not found.')
    );
    await first;

    expect(harness.attachments.value.map((attachment) => attachment.id)).toEqual([
      '00000000-0000-4000-8000-000000000001'
    ]);
    expect(harness.consumeAttachments).not.toHaveBeenCalled();

    expect(harness.releaseAttachments).toHaveBeenCalledTimes(1);
    await harness.service.send('REPLACE_CURRENT');
    const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(secondBody.attachmentIds).toEqual(firstBody.attachmentIds);
    expect(secondBody.clientMessageId).not.toBe(firstBody.clientMessageId);
  });
  it.each([
    new TypeError('Failed to fetch'),
    apiErrorFromResponse({}, 502),
    apiErrorFromResponse({}, 503),
    apiErrorFromResponse({}, 504),
    new ApiError('NODE_REQUEST_TIMEOUT', 'The Node response timed out.'),
    new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The input write could not be confirmed.')
  ])('keeps the draft and original message ID after an uncertain send (%s)', async (error) => {
    const harness = pendingRequestHarness();

    const first = harness.service.send();
    const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    harness.rejectRequest(error);
    await first;

    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.request).toHaveBeenCalledOnce();
    expect(harness.notice).toHaveBeenCalledWith(
      translate('errors.MESSAGE_INPUT_NOT_CONFIRMED'),
      'warning',
      error
    );
    await harness.service.send();
    const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);
  });
  it('keeps each unconfirmed send ID when sends to two sessions are interleaved', async () => {
    const harness = pendingRequestHarness();
    const otherSession = { ...session, id: 'session-2' };
    harness.sessions.value = [session, otherSession];
    const unconfirmed = new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The reply was lost.');
    harness.request.mockRejectedValueOnce(unconfirmed).mockRejectedValueOnce(unconfirmed);

    await harness.service.sendFromComposer();
    harness.selectedSessionId.value = otherSession.id;
    await harness.service.sendFromComposer();

    harness.selectedSessionId.value = session.id;
    harness.request.mockResolvedValueOnce(acceptedResult);
    await harness.service.sendFromComposer();
    expect(harness.request.mock.calls[2]).toEqual(harness.request.mock.calls[0]);

    harness.selectedSessionId.value = otherSession.id;
    harness.inputValue.value = 'Immediate Message';
    harness.request.mockResolvedValueOnce({ ...acceptedResult, session: otherSession });
    await harness.service.sendFromComposer();
    expect(harness.request.mock.calls[3]).toEqual(harness.request.mock.calls[1]);
  });
  it('keeps stopped text without resending or reusing its consumed attachment', async () => {
    const harness = pendingRequestHarness();
    const sent: ComposerAttachment = {
      id: 'sent-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'image.png', size: 3, type: 'image/png' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    harness.attachments.value = [sent];
    const first = harness.service.send();
    const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    expect(harness.inputValue.value).toBe('Immediate Message');
    harness.rejectRequest(new ApiError('MESSAGE_SEND_CANCELLED', 'The send was stopped.'));
    await first;

    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.request).toHaveBeenCalledOnce();
    expect(harness.notice).not.toHaveBeenCalled();
    expect(harness.attachments.value).toEqual([]);
    await harness.service.send();
    const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(secondBody.attachmentIds).toEqual([]);
    expect(secondBody.clientMessageId).not.toBe(firstBody.clientMessageId);
  });
  it('Serializes skill tokens into hidden model input tags and clears them after success', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: true
      }
    ];
    harness.inputValue.value = 'Immediate Message';

    const sending = harness.service.send();
    const body = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    expect(composerVisibleText(body.content)).toBe('Immediate Message');
    expect(parseComposerTags(body.content)).toContainEqual(
      expect.objectContaining({
        kind: 'mar_skills',
        payload: expect.objectContaining({
          action: 'use',
          skills: [
            {
              name: 'db-query',
              source: 'WORKSPACE',
              path: '/workspace/.agents/skills/db-query/SKILL.md'
            }
          ]
        })
      })
    );
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.skillTokens.value).toEqual([]);
  });
  it('Allows sending selected skills when the body is empty', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: true
      }
    ];
    harness.inputValue.value = '';

    const sending = harness.service.send();
    const body = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    expect(composerVisibleText(body.content)).toBe('');
    expect(parseComposerTags(body.content)).toContainEqual(
      expect.objectContaining({
        kind: 'mar_skills',
        payload: expect.objectContaining({ action: 'use' })
      })
    );
    expect(body.content).not.toContain('[invoke skill]');
    harness.resolveRequest(acceptedResult);
    await sending;

    expect(harness.skillTokens.value).toEqual([]);
  });
  it('Blocks sending and preserves the complete draft when a skill token is invalid', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: false
      }
    ];
    harness.inputValue.value = 'Immediate Message';

    await harness.service.send();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.skillTokens.value).toHaveLength(1);
    expect(harness.notice).toHaveBeenCalledWith(translate('composer.skillUnavailable'), 'warning');
  });
  it('Does not clear only the body and leave an orphaned skill token when token state changes during sending', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: true
      }
    ];
    harness.inputValue.value = 'Immediate Message';

    const sending = harness.service.send();
    harness.skillTokens.value = harness.skillTokens.value.map((token) => ({ ...token }));
    harness.resolveRequest(acceptedResult);
    await sending;

    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.skillTokens.value).toHaveLength(1);
  });
  it('Releases the submission state after eight seconds, preserves the draft, and retries with the same message ID', async () => {
    vi.useFakeTimers();
    try {
      const harness = pendingRequestHarness();
      const first = harness.service.send();

      await vi.advanceTimersByTimeAsync(7_999);
      expect(harness.submission.pending.value).toBe(true);
      expect(harness.notice).not.toHaveBeenCalled();
      await harness.service.send();
      expect(harness.request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(harness.submission.pending.value).toBe(false);
      expect(harness.releaseAttachments).not.toHaveBeenCalled();
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(harness.notice).toHaveBeenCalledWith(
        translate('workbench.submissionTimedOut'),
        'warning'
      );

      const second = harness.service.send();
      const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
      const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
      expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);

      harness.resolveRequest(acceptedResult);
      await Promise.all([first, second]);
      expect(harness.inputValue.value).toBe('');
      expect(harness.releaseAttachments).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it('retries a timed-out new session through start without sending its local draft ID to Node', async () => {
    vi.useFakeTimers();
    try {
      const harness = pendingRequestHarness({ draft: true });
      const first = harness.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(harness.draftOpen.value).toBe(false);
      expect(harness.selectedSessionId.value).toBe('draft:session-1');
      expect(harness.notice).toHaveBeenCalledWith(
        translate('workbench.submissionTimedOut'),
        'warning'
      );
      const second = harness.service.send();
      await Promise.resolve();
      expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
        '/api/agent-sessions/start',
        '/api/agent-sessions/start'
      ]);
      const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
      const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
      expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);
      expect(secondBody).toEqual(firstBody);
      harness.resolveRequest(acceptedResult);
      await Promise.all([first, second]);
      expect(harness.inputValue.value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    new ApiError('NODE_REQUEST_TIMEOUT', 'The Node response timed out.'),
    new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The input write could not be confirmed.'),
    new ApiError('NETWORK_UNAVAILABLE', 'The network connection was lost.'),
    apiErrorFromResponse({}, 502),
    apiErrorFromResponse({}, 503),
    apiErrorFromResponse({}, 504),
    new SyntaxError('Unexpected end of JSON input'),
    new TypeError('Failed to read the response body')
  ])('reuses the provisional session and original start request after %s', async (error) => {
    const harness = pendingRequestHarness({ draft: true });
    const first = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.rejectRequest(error);
    await first;

    expect(harness.selectedSessionId.value).toBe('draft:session-1');
    expect(harness.inputValue.value).toBe('Immediate Message');
    await harness.service.send();
    expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
  });
  it('does not treat a local failure before dispatch as an unconfirmed send', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const error = new TypeError('Unable to update the scroll position');
    harness.scrollToLatest.mockImplementationOnce(() => {
      throw error;
    });

    await harness.service.sendFromComposer();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.sessions.value).toEqual([]);
    expect(harness.draftOpen.value).toBe(true);
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.notice).toHaveBeenCalledWith(expect.any(String), 'error', error);
  });
  it('preserves an earlier unconfirmed start when a local failure prevents the retry', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const first = harness.service.sendFromComposer();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.rejectRequest(apiErrorFromResponse({}, 504));
    await first;

    harness.scrollToLatest.mockImplementationOnce(() => {
      throw new TypeError('Unable to update the scroll position');
    });
    await harness.service.sendFromComposer();
    expect(harness.request).toHaveBeenCalledOnce();
    expect(harness.selectedSessionId.value).toBe('draft:session-1');
    expect(harness.inputValue.value).toBe('Immediate Message');

    harness.request.mockResolvedValueOnce(acceptedResult);
    await harness.service.sendFromComposer();
    expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
    expect(harness.inputValue.value).toBe('');
  });
  it.each([undefined, {}, { session: { ...session, id: '' } }, { session: { ...session, id: 1 } }])(
    'does not settle a send when its success response lacks a session identity (%j)',
    async (result) => {
      const harness = pendingRequestHarness({ draft: true });
      const first = harness.service.sendFromComposer();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      harness.resolveRequest(result);
      await first;

      expect(harness.selectedSessionId.value).toBe('draft:session-1');
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(harness.consumeAttachments).not.toHaveBeenCalled();
      expect(harness.recordComposerSend).not.toHaveBeenCalled();
      expect(harness.submission.pending.value).toBe(false);
      expect(harness.notice).toHaveBeenCalledWith(
        translate('errors.MESSAGE_INPUT_NOT_CONFIRMED'),
        'warning',
        expect.any(Error)
      );

      harness.request.mockResolvedValueOnce(acceptedResult);
      await harness.service.sendFromComposer();
      expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
      expect(harness.inputValue.value).toBe('');
    }
  );
  it.each([
    { draft: false, code: 'NODE_OFFLINE' },
    { draft: true, code: 'NODE_OFFLINE' },
    { draft: false, code: 'CSRF_INVALID' },
    { draft: true, code: 'CSRF_INVALID' }
  ])(
    'keeps the original send identity after retry rejection $code (new session: $draft)',
    async ({ draft, code }) => {
      const harness = pendingRequestHarness({ draft });
      const first = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      harness.rejectRequest(apiErrorFromResponse({}, 504));
      await first;

      const rejection = new ApiError(code, 'The retry did not reach the Node.');
      harness.request.mockRejectedValueOnce(rejection);
      await harness.service.send();
      expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(harness.notice).toHaveBeenLastCalledWith(expect.any(String), 'error', rejection);
      if (draft) expect(harness.selectedSessionId.value).toBe('draft:session-1');

      harness.request.mockResolvedValueOnce(acceptedResult);
      await harness.service.send();
      expect(harness.request.mock.calls[2]).toEqual(harness.request.mock.calls[0]);
      expect(harness.inputValue.value).toBe('');
    }
  );
  it('starts a new send only after a retry confirms that the original input was stopped', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const first = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.rejectRequest(apiErrorFromResponse({}, 504));
    await first;

    harness.request.mockRejectedValueOnce(new ApiError('MESSAGE_SEND_CANCELLED', 'Input stopped.'));
    await harness.service.send();
    expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
    expect(harness.sessions.value).toEqual([]);
    expect(harness.draftOpen.value).toBe(true);
    expect(harness.inputValue.value).toBe('Immediate Message');

    harness.request.mockResolvedValueOnce(acceptedResult);
    await harness.service.send();
    const messageId = (index: number) =>
      JSON.parse(String(harness.request.mock.calls[index]?.[1]?.body)).clientMessageId;
    expect(messageId(2)).not.toBe(messageId(0));
    expect(harness.inputValue.value).toBe('');
  });
  it.each(['MESSAGE_SEND_CANCELLED', 'NODE_OFFLINE'])(
    'restores the new-session composer on a definitive first send failure after the local waiting window (%s)',
    async (code) => {
      vi.useFakeTimers();
      try {
        const harness = pendingRequestHarness({ draft: true });
        const first = harness.service.send();
        await vi.advanceTimersByTimeAsync(8_000);
        harness.rejectRequest(new ApiError(code, 'The first send did not reach the SDK.'));
        await first;
        expect(harness.sessions.value).toEqual([]);
        expect(harness.draftOpen.value).toBe(true);
        expect(harness.inputValue.value).toBe('Immediate Message');
      } finally {
        vi.useRealTimers();
      }
    }
  );
  it.each(['original', 'retry'] as const)(
    'settles a retried send only once when the %s response arrives first',
    async (firstResponse) => {
      vi.useFakeTimers();
      const harness = pendingRequestHarness();
      const original = Promise.withResolvers<typeof acceptedResult>();
      const retry = Promise.withResolvers<typeof acceptedResult>();
      harness.request.mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
      try {
        const originalSend = harness.service.sendFromComposer();
        await vi.advanceTimersByTimeAsync(8_000);
        const retrySend = harness.service.sendFromComposer();
        expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);

        const [first, second] =
          firstResponse === 'original' ? [original, retry] : [retry, original];
        first.resolve(acceptedResult);
        await (firstResponse === 'original' ? originalSend : retrySend);
        expect(harness.inputValue.value).toBe('');
        expect(harness.submission.pending.value).toBe(false);
        harness.inputValue.value = 'Immediate Message';

        second.resolve(acceptedResult);
        await Promise.all([originalSend, retrySend]);
        expect(harness.inputValue.value).toBe('Immediate Message');
        expect(harness.consumeAttachments).toHaveBeenCalledOnce();
        expect(harness.recordComposerSend).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    }
  );
  it.each(['original', 'retry'] as const)(
    'settles a cancelled start once when the %s response arrives first',
    async (firstResponse) => {
      vi.useFakeTimers();
      const harness = pendingRequestHarness({ draft: true });
      const original = Promise.withResolvers<typeof acceptedResult>();
      const retry = Promise.withResolvers<typeof acceptedResult>();
      harness.request.mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
      try {
        const originalSend = harness.service.sendFromComposer();
        await vi.advanceTimersByTimeAsync(8_000);
        const retrySend = harness.service.sendFromComposer();
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.request).toHaveBeenCalledTimes(2);
        expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);

        const [first, second] =
          firstResponse === 'original' ? [original, retry] : [retry, original];
        const cancellation = new ApiError('MESSAGE_SEND_CANCELLED', 'Input stopped.');
        first.reject(cancellation);
        await (firstResponse === 'original' ? originalSend : retrySend);
        expect(harness.sessions.value).toEqual([]);
        expect(harness.draftOpen.value).toBe(true);
        expect(harness.inputValue.value).toBe('Immediate Message');
        expect(harness.submission.pending.value).toBe(false);

        harness.request.mockResolvedValueOnce(acceptedResult);
        await harness.service.sendFromComposer();
        expect(harness.request.mock.calls[2]).not.toEqual(harness.request.mock.calls[0]);
        second.reject(cancellation);
        await Promise.all([originalSend, retrySend]);
        expect(harness.consumeAttachments).toHaveBeenCalledTimes(2); // One cancellation and one success.
        expect(harness.inputValue.value).toBe('');
      } finally {
        vi.useRealTimers();
      }
    }
  );
  it('does not warn about a pending retry after the original send succeeds', async () => {
    vi.useFakeTimers();
    const harness = pendingRequestHarness();
    const original = Promise.withResolvers<typeof acceptedResult>();
    const retry = Promise.withResolvers<typeof acceptedResult>();
    harness.request.mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
    try {
      const originalSend = harness.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      const retrySend = harness.service.send();
      expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
      original.resolve(acceptedResult);
      await originalSend;
      harness.notice.mockClear();

      await vi.advanceTimersByTimeAsync(8_000);
      expect(harness.notice).not.toHaveBeenCalled();
      harness.inputValue.value = 'Another message';
      const nextSend = harness.service.send();
      retry.reject(new ApiError('NODE_REQUEST_TIMEOUT', 'The Node response timed out.'));
      await retrySend;

      expect(harness.notice).not.toHaveBeenCalled();
      expect(harness.submission.pending.value).toBe(true);
      expect(harness.inputValue.value).toBe('Another message');
      harness.resolveRequest(acceptedResult);
      await nextSend;
    } finally {
      vi.useRealTimers();
    }
  });
  it('Clears an unchanged draft after a late success but preserves content edited by the user', async () => {
    vi.useFakeTimers();
    try {
      const unchanged = pendingRequestHarness();
      const unchangedSending = unchanged.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      unchanged.resolveRequest(acceptedResult);
      await unchangedSending;
      expect(unchanged.inputValue.value).toBe('');

      const changed = pendingRequestHarness();
      const changedSending = changed.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      changed.inputValue.value = 'User-edited draft';
      changed.resolveRequest(acceptedResult);
      await changedSending;
      expect(changed.inputValue.value).toBe('User-edited draft');
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['node', 'workspace', 'session', 'new draft'])(
    'does not show a submission timeout after switching %s',
    async (target) => {
      vi.useFakeTimers();
      try {
        const harness = pendingRequestHarness({ draft: target === 'new draft' });
        const sending = harness.service.send();
        await Promise.resolve();
        if (target === 'node') harness.selectedNodeId.value = 'other-node';
        if (target === 'workspace') harness.selectedWorkspaceId.value = 'other-workspace';
        if (target === 'session') harness.selectedSessionId.value = 'other-session';
        if (target === 'new draft') harness.selectedSessionId.value = undefined;
        await vi.advanceTimersByTimeAsync(8_000);
        expect(harness.notice).not.toHaveBeenCalled();
        expect(harness.submission.pending.value).toBe(false);
        harness.resolveRequest(acceptedResult);
        await sending;
      } finally {
        vi.useRealTimers();
      }
    }
  );
});
