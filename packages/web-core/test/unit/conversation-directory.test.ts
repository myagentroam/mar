import { describe, it, expect, vi } from 'vitest';
import { h, ref, shallowRef } from 'vue';
import { useConversationWaterfall } from '../../src/service/conversation-waterfall.js';
import { flushComponent, renderComponent } from './support/component-renderer.js';
import {
  createConversationDirectoryService,
  mergeConversationSummary
} from '../../src/service/conversation-directory-service.js';

const project = { id: 'p', name: 'Research', createdAt: 1, pinnedAt: null };
const group = { kind: 'project', projectId: 'p' } as const;
const ungrouped = { kind: 'ungrouped' } as const;
const item = {
  id: 'c',
  nodeId: 'n',
  templateId: 't',
  templateName: 'Example',
  title: 'Example',
  titleSource: 'DEFAULT',
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1,
  pinnedAt: null,
  projectId: 'p',
  directoryVersion: 1,
  activity: { status: 'IDLE', version: 0, updatedAt: 0 }
} as const;
function fixture() {
  const request = vi.fn();
  const directory = createConversationDirectoryService({
    request,
    pageSize: 2
  });
  return { request, directory };
}

describe('Personal conversation directory', () => {
  it('refreshes renamed search hits without a bottom intersection and defers hidden searches', async () => {
    const { request, directory } = fixture();
    const hit = { ...item, title: 'MAR', projectId: null };
    const restored = { ...hit, directoryVersion: 3 };
    request
      .mockResolvedValueOnce({ items: [hit], nextCursor: 'old' })
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockResolvedValueOnce({ items: [restored], nextCursor: 'new' });
    await directory.searchDirectory('MAR');
    const open = ref(true);
    const view = renderComponent({
      setup() {
        const root = shallowRef<HTMLElement>();
        useConversationWaterfall(root, directory, () => open.value);
        return () => h('div', { ref: root });
      }
    });
    try {
      directory.upsertDirectoryItem({ ...hit, title: 'Other', directoryVersion: 2 });
      await flushComponent();
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1]![0]).toBe(request.mock.calls[0]![0]);
      expect(directory.searchItems.value).toEqual([]);
      open.value = false;
      directory.upsertDirectoryItem(restored);
      await flushComponent();
      expect(request).toHaveBeenCalledTimes(2);
      open.value = true;
      await flushComponent();
      expect(directory.searchItems.value).toEqual([restored]);
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
    }
  });
  it('keeps search hits on failed refresh and retries from the first page', async () => {
    const { request, directory } = fixture();
    const failure = new Error('offline');
    request
      .mockResolvedValueOnce({ items: [item], projects: [project], nextCursor: 'old' })
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ items: [], projects: [], nextCursor: null });
    await directory.searchDirectory('Example');
    await expect(directory.searchDirectory('Example')).rejects.toBe(failure);
    expect(directory.searchItems.value).toEqual([item]);
    expect(directory.searchRange.value).toMatchObject({
      error: failure,
      stale: true,
      nextCursor: null
    });
    await directory.loadDirectoryPage(directory.searchRange.value!.scope);
    expect(request.mock.calls[2]![0]).not.toContain('cursor=');
    expect(directory.searchItems.value).toEqual([]);
  });
  it('invalidates search labels on project updates and discards an in-flight page on deletion', async () => {
    const { request, directory } = fixture();
    const late = Promise.withResolvers<unknown>();
    request
      .mockResolvedValueOnce({ items: [item], projects: [project], nextCursor: 'old' })
      .mockReturnValueOnce(late.promise);
    await directory.searchDirectory('Example');
    directory.applyDirectoryMessage({
      type: 'conversation.project',
      operation: 'updated',
      projectId: 'p'
    });
    expect(directory.searchRange.value).toMatchObject({ stale: true, nextCursor: null });
    const pending = directory.loadDirectoryPage(directory.searchRange.value!.scope);
    directory.applyDirectoryMessage({
      type: 'conversation.project',
      operation: 'deleted',
      projectId: 'p'
    });
    late.resolve({ items: [item], projects: [project], nextCursor: 'invalid' });
    await pending;
    expect(directory.searchRange.value).toMatchObject({ stale: true, nextCursor: null });
    expect(directory.findProject('p')).toBeUndefined();
    expect(directory.searchItems.value[0]?.projectId).toBeNull();
  });
  it('does not restore a revoked assistant from a late read at the same binding revision', async () => {
    const { request, directory } = fixture();
    const late = Promise.withResolvers<unknown>();
    const visible = { revision: 1, bound: true, item };
    const hidden = { ...visible, item: null };
    const hiddenState = {
      ...hidden,
      autoHandle: false,
      autoRevision: 0,
      autoPreferenceSupported: false
    };
    request.mockReturnValueOnce(late.promise).mockResolvedValueOnce(hidden);
    directory.refreshBinding();
    directory.applyDirectoryMessage({ type: 'conversation.personal-agent' });
    await vi.waitFor(() => expect(directory.binding.value).toEqual(hiddenState));
    late.resolve(visible);
    await late.promise;
    expect(directory.binding.value).toEqual(hiddenState);
    expect(directory.findConversation('n', 'c')).toBeUndefined();
  });
  it('keeps the newer auto preference when a stale preference read arrives', async () => {
    const { request, directory } = fixture();
    const current = {
      revision: 1,
      autoHandle: true,
      autoRevision: 3,
      bound: true,
      item
    };
    const currentState = { ...current, autoPreferenceSupported: true };
    const stale = Promise.withResolvers<unknown>();
    request.mockResolvedValueOnce(current).mockReturnValueOnce(stale.promise);
    directory.refreshBinding();
    await vi.waitFor(() => expect(directory.binding.value).toEqual(currentState));
    directory.refreshBinding();
    stale.resolve({ ...current, autoHandle: false, autoRevision: 2 });
    await stale.promise;
    await Promise.resolve();
    expect(directory.binding.value).toEqual(currentState);
  });
  it('keeps legacy server responses parseable and hides automatic handling', async () => {
    const { request, directory } = fixture();
    request.mockResolvedValueOnce({ revision: 1, bound: true, item });
    directory.refreshBinding();
    await vi.waitFor(() => expect(directory.binding.value?.revision).toBe(1));
    expect(directory.binding.value).toMatchObject({
      autoHandle: false,
      autoRevision: 0,
      autoPreferenceSupported: false
    });
  });
  it('removes a revoked title from the project without deleting the binding or preventing restored access', async () => {
    const { request, directory } = fixture();
    const visible = { revision: 1, bound: true, item };
    const hidden = { ...visible, item: null };
    const hiddenState = {
      ...hidden,
      autoHandle: false,
      autoRevision: 0,
      autoPreferenceSupported: false
    };
    request
      .mockResolvedValueOnce({ items: [item], nextCursor: null })
      .mockResolvedValueOnce(visible)
      .mockResolvedValueOnce(hidden)
      .mockResolvedValueOnce(visible);
    await directory.loadDirectoryPage(group);
    directory.refreshBinding();
    await vi.waitFor(() => expect(directory.personalAgent.value).toEqual(item));
    directory.refreshBinding();
    await vi.waitFor(() => expect(directory.binding.value).toEqual(hiddenState));
    expect(directory.directoryItems(group)).toEqual([]);
    expect(request).toHaveBeenCalledTimes(3);
    directory.refreshBinding();
    await vi.waitFor(() => expect(directory.personalAgent.value).toEqual(item));
  });
  it('rebuilds the loaded project prefix using the new cursor after a move', async () => {
    const { request, directory } = fixture();
    const [a, b, c] = ['a', 'b', 'c'].map((id, i) => ({ ...project, id, pinnedAt: 3 - i }));
    request
      .mockResolvedValueOnce({ items: [a, b], nextCursor: 'old' })
      .mockResolvedValueOnce({ items: [c], nextCursor: null })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ items: [c, a], nextCursor: 'new' })
      .mockImplementationOnce(async () => {
        expect(directory.projects.value.map((p) => p.id)).toEqual(['a', 'b', 'c']);
        return { items: [b], nextCursor: null };
      });
    await directory.loadProjects();
    await directory.loadMoreProjects();
    await directory.movePin({ kind: 'project', source: 'c', target: 'a', position: 'before' });
    expect(request).toHaveBeenLastCalledWith('/api/conversation-projects?limit=2&cursor=new');
    expect(directory.projects.value.map((p) => p.id)).toEqual(['c', 'a', 'b']);
  });
  it('keeps the complete chat prefix when a push supersedes a move mid-refresh', async () => {
    const { request, directory } = fixture();
    const [a, b, c] = ['a', 'b', 'c'].map((id, i) => ({ ...item, id, pinnedAt: 3 - i }));
    const late = Promise.withResolvers<unknown>();
    request
      .mockResolvedValueOnce({ items: [a, b], nextCursor: 'old' })
      .mockResolvedValueOnce({ items: [c], nextCursor: null })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ items: [c, a], nextCursor: 'middle' })
      .mockReturnValueOnce(late.promise);
    await directory.loadDirectoryPage(group);
    await directory.loadMoreDirectory(group);
    const moving = directory.movePin({
      kind: 'conversation',
      projectId: 'p',
      source: { nodeId: 'n', id: 'c' },
      target: { nodeId: 'n', id: 'a' },
      position: 'before'
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
    const ids = () => directory.directoryItems(group).map((i) => i.id);
    expect(ids()).toEqual(['a', 'b', 'c']);
    const current = { ...c, pinnedAt: 4, directoryVersion: 2 };
    directory.applyDirectoryMessage({
      type: 'conversation.directory',
      nodeId: 'n',
      conversationId: 'c',
      directoryVersion: 2,
      item: current
    });
    late.resolve({ items: [b], nextCursor: 'obsolete' });
    await moving;
    expect(directory.getRange(group)).toMatchObject({ stale: true, nextCursor: null });
    request
      .mockResolvedValueOnce({ items: [current, a], nextCursor: 'fresh' })
      .mockResolvedValueOnce({ items: [b], nextCursor: null });
    await directory.loadDirectoryPage(group);
    expect(ids()).toEqual(['c', 'a', 'b']);
    expect(directory.getRange(group).nextCursor).toBeNull();
  });
  it('refreshes only the reordered range without needing a push', async () => {
    const { request, directory } = fixture();
    const other = { ...item, id: 'd', pinnedAt: 1 };
    request
      .mockResolvedValueOnce({ items: [{ ...item, pinnedAt: 2 }, other], nextCursor: 'old' })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        items: [other, { ...item, pinnedAt: 0, directoryVersion: 2 }],
        nextCursor: null
      });
    await directory.loadDirectoryPage(group);
    await directory.movePin({
      kind: 'conversation',
      projectId: 'p',
      source: { nodeId: 'n', id: 'c' },
      target: { nodeId: 'n', id: 'd' },
      position: 'after'
    });
    expect(directory.directoryItems(group).map((i) => i.id)).toEqual(['d', 'c']);
    expect(directory.getRange(group).nextCursor).toBeNull();
    expect(directory.projectsStale.value).toBe(false);
  });
  it('allows a fresh authorized read after access returns, not a late response or a deleted chat', async () => {
    const { request, directory } = fixture();
    const old = Promise.withResolvers<unknown>();
    const current = { ...item, directoryVersion: 2 };
    const page = { items: [current], nextCursor: null };
    request.mockReturnValueOnce(old.promise).mockResolvedValue(page);
    const pending = directory.loadLatestConversation();
    const hidden = {
      type: 'conversation.directory',
      nodeId: 'n',
      conversationId: 'c',
      directoryVersion: 2,
      item: null
    };
    directory.applyDirectoryMessage(hidden);
    old.resolve(page);
    expect(await pending).toBeUndefined();
    directory.upsertDirectoryItem(item);
    expect(directory.findConversation('n', 'c')).toBeUndefined();
    expect(await directory.loadLatestConversation()).toEqual(current);
    directory.remove('n', 'c');
    expect(await directory.loadLatestConversation()).toBeUndefined();
  });
  it('fences an old page across a Node restart without dropping other Nodes or metadata', async () => {
    const { directory, request } = fixture();
    const gate = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(gate.promise);
    const read = directory.loadDirectoryPage(group);
    directory.clearActivity('n');
    const active = { status: 'RUNNING', version: 9, updatedAt: 9 };
    directory.applyDirectoryMessage({
      type: 'conversation.activity',
      nodeId: 'n',
      conversationId: 'c',
      activity: { status: 'CANCELLING', version: 1, updatedAt: 10 }
    });
    gate.resolve({
      items: [
        { ...item, activity: active },
        { ...item, nodeId: 'other', activity: active }
      ],
      nextCursor: null
    });
    await read;
    expect(directory.directoryItems(group).map((row) => row.activity.status)).toEqual([
      'CANCELLING',
      'RUNNING'
    ]);
  });
  it('accepts newer activity without reverting a newer directory version', () => {
    const { directory } = fixture();
    directory.upsertDirectoryItem({ ...item, title: 'Custom', directoryVersion: 2 });
    directory.upsertDirectoryItem({
      ...item,
      activity: { status: 'RUNNING', version: 3, updatedAt: 3 }
    });
    expect(directory.findConversation('n', 'c')).toMatchObject({
      title: 'Custom',
      activity: { status: 'RUNNING' }
    });
  });
  it('discards a late project append and child page after deletion without replacing the refreshed cursor', async () => {
    const { request, directory } = fixture();
    const append = Promise.withResolvers<unknown>();
    const child = Promise.withResolvers<unknown>();
    const other = { ...project, id: 'other' };
    request
      .mockResolvedValueOnce({ items: [project], nextCursor: 'old' })
      .mockReturnValueOnce(append.promise)
      .mockReturnValueOnce(child.promise)
      .mockResolvedValueOnce({ items: [other], nextCursor: 'current' });
    await directory.loadProjects();
    const pending = [directory.loadMoreProjects(), directory.loadDirectoryPage(group)];
    directory.applyDirectoryMessage({
      type: 'conversation.project',
      operation: 'deleted',
      projectId: 'p'
    });
    await directory.loadProjects();
    append.resolve({ items: [project, { ...project, id: 'late' }], nextCursor: null });
    child.resolve({ items: [item], nextCursor: null });
    await Promise.all(pending);
    expect(directory.projects.value).toEqual([other]);
    expect(directory.projectsCursor.value).toBe('current');
    expect(directory.findProject('p')).toBeUndefined();
    expect(directory.findConversation('n', 'c')).toBeUndefined();
    expect(directory.ranges.value.size).toBe(0);
  });
  it('retains the project label for a draft or filtered chat outside a refreshed first page', async () => {
    const { request, directory } = fixture();
    const firstPage = { items: [{ ...project, id: 'first', name: 'First' }], nextCursor: 'second' };
    request
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce({ items: [project], nextCursor: null })
      .mockResolvedValueOnce(firstPage);
    await directory.loadProjects();
    await directory.loadMoreProjects();
    await directory.loadProjects();
    expect(directory.projects.value.map((p) => p.id)).toEqual(['first']);
    expect(directory.findProject('p')?.name).toBe('Research');
    directory.applyDirectoryMessage({
      type: 'conversation.project',
      operation: 'deleted',
      projectId: 'p'
    });
    expect(directory.findProject('p')).toBeUndefined();
  });
  it('invalidates the previous range when another range reveals a missed move', async () => {
    const { request, directory } = fixture();
    request.mockResolvedValueOnce({ items: [item], nextCursor: 'old' }).mockResolvedValueOnce({
      items: [{ ...item, projectId: null, directoryVersion: 2 }],
      nextCursor: null
    });
    await directory.loadDirectoryPage(group);
    await directory.loadDirectoryPage(ungrouped);
    expect(directory.getRange(group)).toMatchObject({ stale: true, nextCursor: null });
    expect(directory.getRange(ungrouped).stale).toBe(false);
    expect(directory.directoryItems(ungrouped)).toHaveLength(1);
  });
  it('invalidates both scopes when a location read discovers a move without inserting page members', async () => {
    const { request, directory } = fixture();
    request
      .mockResolvedValueOnce({ items: [item], nextCursor: 'before' })
      .mockResolvedValueOnce({ items: [], nextCursor: 'after' })
      .mockResolvedValueOnce({
        conversation: { ...item, projectId: null, directoryVersion: 2 },
        project: null
      });
    await directory.loadDirectoryPage(group);
    await directory.loadDirectoryPage(ungrouped);
    await directory.locateConversation('n', 'c');
    for (const scope of [group, ungrouped])
      expect(directory.getRange(scope)).toMatchObject({ stale: true, nextCursor: null });
    expect(directory.directoryItems(ungrouped)).toEqual([]);
  });
  it('merges independent runtime, activity and directory revisions', () => {
    const current = {
      ...item,
      sessionId: 's',
      activeVersionId: 'v1',
      status: 'ACTIVE' as const,
      modelId: 'm',
      title: 'Custom',
      directoryVersion: 3
    };
    const runtime = {
      ...current,
      updatedAt: 10,
      modelId: 'next',
      title: 'Old',
      directoryVersion: 2
    };
    expect(mergeConversationSummary(runtime, current)).toMatchObject({
      title: 'Custom',
      directoryVersion: 3,
      modelId: 'next'
    });
    const { directory } = fixture();
    directory.upsertDirectoryItem(item);
    const message = {
      type: 'conversation.activity',
      nodeId: 'n',
      conversationId: 'c',
      activity: { status: 'RUNNING', version: 8, updatedAt: 9 }
    };
    directory.applyDirectoryMessage(message);
    directory.clearActivity('n');
    expect(directory.findConversation('n', 'c')?.activity.status).toBe('IDLE');
    directory.applyDirectoryMessage({ ...message, activity: { ...message.activity, version: 1 } });
    expect(directory.findConversation('n', 'c')?.activity.version).toBe(1);
  });
  it('keeps the active location independent from page membership and rejects a late deleted project', async () => {
    const { request, directory } = fixture();
    request.mockResolvedValueOnce({ conversation: item, project });
    await directory.locateConversation('n', 'c');
    expect(directory.directoryItems(group)).toEqual([]);
    expect(directory.projects.value).toEqual([]);
    const late = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(late.promise);
    const lookup = directory.locateConversation('n', 'c');
    directory.applyDirectoryMessage({
      type: 'conversation.project',
      operation: 'deleted',
      projectId: 'p'
    });
    late.resolve({ conversation: item, project });
    expect(await lookup).toMatchObject({ conversation: { projectId: null }, project: null });
    expect(directory.isProjectDeleted('p')).toBe(true);
  });
  it('discards a pending append after a move, without resetting unrelated groups', async () => {
    const { request, directory } = fixture();
    const other = { kind: 'project', projectId: 'other' } as const;
    request
      .mockResolvedValueOnce({ items: [item], nextCursor: 'next' })
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockResolvedValueOnce({ items: [], nextCursor: 'other-page' });
    for (const scope of [group, ungrouped, other]) await directory.loadDirectoryPage(scope);
    const late = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(late.promise);
    const append = directory.loadMoreDirectory(group);
    directory.upsertDirectoryItem({ ...item, projectId: null, directoryVersion: 2 });
    late.resolve({ items: [{ ...item, id: 'late' }], nextCursor: 'stale' });
    await append;
    for (const scope of [group, ungrouped])
      expect(directory.getRange(scope)).toMatchObject({
        stale: true,
        nextCursor: null,
        loading: false
      });
    expect(directory.getRange(other)).toMatchObject({ stale: false, nextCursor: 'other-page' });
    expect(directory.loadedConversations.value).toEqual([]);
    expect(directory.findConversation('n', 'late')).toBeUndefined();
  });
  it('invalidates an activity cursor without locally sorting the displayed prefix', async () => {
    const { request, directory } = fixture();
    const b = { ...item, id: 'b' };
    request.mockResolvedValueOnce({ items: [item, b], nextCursor: 'old' });
    await directory.loadDirectoryPage(group);
    const updated = { ...b, lastActivityAt: 7, directoryVersion: 2 };
    directory.upsertDirectoryItem(updated);
    expect(directory.directoryItems(group).map((row) => row.id)).toEqual(['c', 'b']);
    expect(directory.getRange(group)).toMatchObject({ stale: true, nextCursor: null });
    request.mockResolvedValueOnce({ items: [updated, item], nextCursor: 'new' });
    await directory.loadDirectoryPage(group);
    expect(directory.directoryItems(group).map((row) => row.id)).toEqual(['b', 'c']);
  });
  it('keeps Server order on activity and title updates, and fences requests at logout', async () => {
    const { request, directory } = fixture();
    request.mockResolvedValueOnce({ items: [item, { ...item, id: 'b' }], nextCursor: 'next' });
    await directory.loadDirectoryPage(group);
    directory.applyDirectoryMessage({
      type: 'conversation.activity',
      nodeId: 'n',
      conversationId: 'b',
      activity: { status: 'RUNNING', updatedAt: 8, version: 2 }
    });
    directory.upsertDirectoryItem({ ...item, id: 'b', title: 'Renamed', directoryVersion: 2 });
    expect(directory.directoryItems(group)).toMatchObject([
      { id: 'c' },
      { id: 'b', title: 'Renamed', activity: { status: 'RUNNING' } }
    ]);
    expect(directory.getRange(group).nextCursor).toBe('next');
    const late = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(late.promise);
    const append = directory.loadMoreDirectory(group);
    directory.clear();
    late.resolve({ items: [item], nextCursor: null });
    await append;
    expect(directory.findConversation('n', 'c')).toBeUndefined();
  });
});
