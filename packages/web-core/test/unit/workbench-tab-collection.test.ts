import { expect, it, vi } from 'vitest';
import {
  createWorkbenchTabCollection,
  chatTab,
  draftTab
} from '../../src/service/workbench-tab-collection.js';
const work = { id: 'n:a', nodeId: 'n', workspaceId: 'a', label: 'A' };
function fixture() {
  const release = vi.fn();
  const tabs = createWorkbenchTabCollection({ maxTabs: 2, onEvict: release, onChange: vi.fn() });
  return { tabs, release, ids: () => tabs.all.value.map((tab) => tab.id) };
}
it('uses one recency clock for workspaces, chats and the single movable unpinnable draft', () => {
  const { tabs, release, ids } = fixture();
  const a = chatTab('n', 'a'),
    b = chatTab('other', 'a');
  tabs.open(work);
  tabs.open(a);
  tabs.setPinned(a.id, true);
  tabs.open(draftTab);
  tabs.open(draftTab);
  tabs.move(draftTab.id, 0);
  tabs.setPinned(draftTab.id, true);
  expect(ids()).toEqual([a.id, draftTab.id, work.id]);
  expect(tabs.all.value[1]?.pinned).not.toBe(true);
  tabs.open(b);
  expect(release).toHaveBeenCalledWith(expect.objectContaining(work));
  expect(ids()).toEqual([a.id, b.id, draftTab.id]);
  tabs.open(a);
  tabs.setPinned(a.id, false);
  expect(ids()).toEqual([a.id, b.id]);
  expect(release).toHaveBeenLastCalledWith(expect.objectContaining(draftTab));
  tabs.open(work);
  expect(ids()).toEqual([work.id, a.id]);
  expect(release).toHaveBeenLastCalledWith(expect.objectContaining(b));
});
it('promotes a draft in place, retaining order, membership and restored pins', () => {
  const { tabs, release, ids } = fixture();
  const a = chatTab('n', 'a');
  tabs.open(draftTab);
  tabs.open(work);
  tabs.promoteDraft(a);
  expect(tabs.mostRecent()?.id).toBe(work.id);
  expect(ids()).toEqual([work.id, a.id]);
  tabs.setPinned(a.id, true);
  tabs.restore(JSON.parse(JSON.stringify(tabs.all.value)));
  tabs.open(draftTab);
  tabs.promoteDraft(a);
  expect(ids()).toEqual([a.id, work.id]);
  expect(tabs.all.value[0]?.pinned).toBe(true);
  expect(release).not.toHaveBeenCalled();
});

it('evicts across domains at eight without releasing a pin or promoted draft', () => {
  const release = vi.fn();
  const tabs = createWorkbenchTabCollection({ maxTabs: 8, onEvict: release, onChange: vi.fn() });
  tabs.open(work);
  const items = Array.from({ length: 8 }, (_, i) => chatTab('n', String(i)));
  for (const tab of items) tabs.open(tab);
  expect(release).toHaveBeenCalledWith(expect.objectContaining(work));
  tabs.setPinned(items[0]!.id, true);
  tabs.open(draftTab);
  tabs.open(work);
  expect(release).toHaveBeenLastCalledWith(expect.objectContaining(items[1]!));
  expect(tabs.all.value).toHaveLength(9);
  tabs.promoteDraft(chatTab('n', 'sent'));
  expect(release).toHaveBeenCalledTimes(2);
  expect(tabs.all.value[0]?.pinned).toBe(true);
});

it('resumes an existing tab without disturbing manual order during keyboard navigation', () => {
  const tabs = createWorkbenchTabCollection({ maxTabs: 3, onEvict: vi.fn(), onChange: vi.fn() });
  const a = chatTab('n', 'a');
  const b = chatTab('n', 'b');
  tabs.open(work);
  tabs.setPinned(work.id, true);
  tabs.open(a);
  tabs.open(b);
  tabs.move(a.id, 1);
  expect(tabs.all.value.map((tab) => tab.id)).toEqual([work.id, a.id, b.id]);
  tabs.open(draftTab);
  tabs.open(b, 'preserve');
  expect(tabs.all.value.map((tab) => tab.id)).toEqual([work.id, draftTab.id, a.id, b.id]);
});

it('brings only the chosen ordinary tab to the front after all pins', () => {
  const onChange = vi.fn();
  const tabs = createWorkbenchTabCollection({ maxTabs: 3, onEvict: vi.fn(), onChange });
  const a = chatTab('n', 'a');
  const b = chatTab('n', 'b');
  const ids = () => tabs.all.value.map((tab) => tab.id);
  for (const tab of [work, a]) {
    tabs.open(tab);
    tabs.setPinned(tab.id, true);
  }
  tabs.open(b);
  tabs.open(draftTab);
  onChange.mockClear();
  const previous = tabs.mostRecent()!.lastActiveAt;
  tabs.open(b);
  expect(tabs.mostRecent()!.lastActiveAt).toBeGreaterThan(previous);
  expect(ids()).toEqual([work.id, a.id, b.id, draftTab.id]);
  expect(onChange).toHaveBeenCalledTimes(1);
  tabs.open(a);
  expect(ids()).toEqual([work.id, a.id, b.id, draftTab.id]);
  expect(tabs.mostRecent()?.id).toBe(a.id);
  tabs.touch(draftTab.id);
  expect(ids()).toEqual([work.id, a.id, draftTab.id, b.id]);
});
