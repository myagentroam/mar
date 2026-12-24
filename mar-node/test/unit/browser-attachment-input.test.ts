import { NodeDatabase } from '../../src/database.js';
import { BrowserBookmarks } from '../../src/browser/browser-bookmarks.js';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import {
  BrowserFrameReceiver,
  type BrowserAttachmentEvent,
  type BrowserFrame,
  type BrowserPageInput
} from '@myagentroam/protocol';
import { BrowserAttachment } from '../../src/browser/browser-attachment.js';
import type { BrowserPageView } from '../../src/browser/browser-page-view.js';
import { BrowserTabs } from '../../src/browser/browser-tabs.js';

const size = { width: 800, height: 600 };
const activeId = randomUUID();
const key = (edge: 'down' | 'up'): Extract<BrowserPageInput, { type: 'key' }> => ({
  type: 'key',
  edge,
  key: 'Shift',
  viewVersion: 1
});

async function fixture(navigation?: {
  resize: (viewport: typeof size) => Promise<void>;
  navigate: (address: string) => Promise<void>;
}) {
  const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  const blocked = Promise.withResolvers<void>();
  const receiver = new BrowserFrameReceiver();
  const frames: BrowserFrame[] = [];
  let viewVersion = 1;
  let viewport = size;
  let refresh: () => void;
  const failed = vi.fn();
  const sendControl = vi.fn<(event: BrowserAttachmentEvent) => void>();
  const releaseInput = vi.fn(async () => {});
  const activity = vi.fn(() => true);
  const snapshot = vi.fn(() => ({ viewVersion, activeId, tabs: [] }));
  const select = vi.fn();
  const input = vi.fn(async (action: BrowserPageInput) => {
    if (action.type === 'key' && action.edge === 'down') await blocked.promise;
  });
  const pickElement = vi.fn<BrowserPageView['pickElement']>();
  const resize = vi.fn(navigation?.resize ?? (async (_viewport: typeof size) => {}));
  const startCapture = vi.fn<BrowserPageView['startCapture']>(async (_options, offer) => {
    offer({ ...size, png });
    return { stop: async () => {} };
  });
  const page = {
    resize: navigation?.resize ?? resize,
    navigate: navigation?.navigate,
    startCapture,
    input,
    pickElement,
    releaseInput
  } as unknown as BrowserPageView;
  const setPageMode = vi.fn<BrowserTabs['setPageMode']>();
  const tabs = {
    setPageMode,
    activeView: page,
    get viewport() {
      return viewport;
    },
    navigateWithViewport: BrowserTabs.prototype.navigateWithViewport,
    select,
    navigationView: (version: number) => (version === viewVersion ? page : undefined),
    snapshot,
    canPickElement: (tabId: string) => tabId === activeId,
    observe: (callback: () => void) => {
      refresh = callback;
      return () => {};
    },
    attach: async () => {},
    detach: async () => {},
    orderInput: (action: () => Promise<void>) => action()
  } as unknown as BrowserTabs;
  const attachment = new BrowserAttachment(
    { resource: tabs, release: vi.fn(), activity },
    {
      relay: false,
      sendAudio: vi.fn(),
      sendFrame: async (bytes) => {
        const frame = receiver.push(bytes);
        if (frame) frames.push(frame);
      },
      sendControl,
      failed,
      deadlineMs: 5000
    }
  );
  const requestFrame = (handshake = false) =>
    attachment.receive({
      type: 'rfb',
      data: Buffer.concat([
        ...(handshake
          ? [Buffer.from('RFB 003.008\n'), Buffer.of(1, 1, 2, 0, 0, 1, 255, 255, 255, 33)]
          : []),
        Buffer.of(3, 1, 0, 0, 0, 0, 0, 4, 0, 3)
      ]).toString('base64')
    });
  const acknowledgeView = async (version: number) => {
    let frame: BrowserFrame | undefined;
    await vi.waitFor(() => {
      frame = frames.find((value) => value.viewVersion === version);
      expect(frame).toBeDefined();
    });
    attachment.receive({ type: 'ack', sequence: frame!.sequence });
  };
  const switchView = () => {
    viewVersion++;
    refresh();
    requestFrame();
    return viewVersion;
  };
  requestFrame(true);
  await acknowledgeView(1);
  const send = (action: BrowserPageInput) => attachment.receive({ type: 'input', action });
  send(key('down'));
  await vi.waitFor(() => expect(input).toHaveBeenCalledWith(key('down')));
  return {
    attachment,
    tabs,
    setPageMode,
    page,
    select,
    send,
    input,
    pickElement,
    failed,
    sendControl,
    activity,
    blocked,
    releaseInput,
    frames,
    resize,
    startCapture,
    snapshot,
    switchView,
    acknowledgeView,
    setViewport: (next: typeof size) => {
      viewport = next;
    },
    nextView: () => acknowledgeView(switchView())
  };
}

it('revalidates an acknowledged browser pick and never confirms changed DOM or a replaced view', async () => {
  const f = await fixture();
  const rect = { x: 7, y: 15, width: 24, height: 20 };
  const element = {
    frameId: 'root',
    backendNodeId: 7,
    url: 'https://app.test/edit?private=yes',
    rect,
    snapshot: { label: 'Save', element: 'button', text: 'Save' }
  };
  const point = { x: 15, y: 20 };
  const ask = async (
    operation: Parameters<BrowserAttachment['receive']>[0] & { type: 'element.pick' }
  ) => {
    f.attachment.receive(operation);
    return vi.waitFor(() => {
      const response = f.sendControl.mock.calls
        .map(([event]) => event)
        .find((event) => event.type === 'element.pick.result' && event.id === operation.id);
      if (response?.type !== 'element.pick.result') throw new Error('Waiting for the picker reply');
      return response.result;
    });
  };
  const request = { type: 'element.pick' as const, tabId: activeId, viewVersion: 1 };
  const preview = () =>
    ask({ ...request, id: randomUUID(), operation: { action: 'preview', point } });
  const click = { x: 16, y: 21 };
  const confirm = (candidateId: string) =>
    ask({
      ...request,
      id: randomUUID(),
      operation: { action: 'confirm', candidateId, point: click }
    });
  try {
    f.snapshot.mockClear();
    f.pickElement.mockResolvedValue(element);
    const first = await preview();
    if (first.status !== 'preview') throw new Error('Expected an element preview');
    expect(first).toEqual({ status: 'preview', candidateId: expect.any(String), rect });
    const failure = { ...element, snapshot: { ...element.snapshot, text: 'Delete' } };
    f.pickElement.mockResolvedValueOnce(failure);
    expect(await confirm(first.candidateId)).toEqual({ status: 'stale' });

    const second = await preview();
    if (second.status !== 'preview') throw new Error('Expected a fresh element preview');
    expect(await preview()).toMatchObject({ status: 'preview' });
    expect(await confirm(second.candidateId)).toEqual({
      status: 'confirmed',
      snapshot: element.snapshot
    });
    expect(f.pickElement).toHaveBeenLastCalledWith(click);
    expect(await confirm(second.candidateId)).toEqual({ status: 'stale' });
    expect(f.snapshot).not.toHaveBeenCalled();

    const third = await preview();
    if (third.status !== 'preview') throw new Error('Expected a new element preview');
    const suspended = Promise.withResolvers<typeof element>();
    f.pickElement.mockReturnValueOnce(suspended.promise);
    const confirmation = confirm(third.candidateId);
    f.switchView();
    suspended.resolve(element);
    expect(await confirmation).toEqual({ status: 'stale' });
  } finally {
    f.blocked.resolve();
    await f.attachment.close();
  }
});

it.each(['resize', 'startCapture'] as const)(
  'ignores a superseded capture %s failure but still reports an active one',
  async (stage) => {
    const f = await fixture();
    const obsolete = Promise.withResolvers<never>();
    const step = f[stage];
    const error = new Error('Fixture capture target was lost');
    try {
      f.blocked.resolve();
      step.mockImplementationOnce(() => obsolete.promise);
      f.switchView();
      await vi.waitFor(() => expect(step).toHaveBeenCalledTimes(2));
      const latest = f.switchView();
      obsolete.reject(error);
      await f.acknowledgeView(latest);
      expect(f.frames.map(({ viewVersion }) => viewVersion)).toEqual([1, latest]);
      expect(f.failed).not.toHaveBeenCalled();
      const input: BrowserPageInput = { type: 'text', viewVersion: latest, text: 'still live' };
      f.send(input);
      await vi.waitFor(() => expect(f.input).toHaveBeenCalledWith(input));

      step.mockImplementationOnce(async () => {
        throw error;
      });
      f.switchView();
      await vi.waitFor(() =>
        expect(f.failed).toHaveBeenCalledExactlyOnceWith('BROWSER_CAPTURE_FAILED')
      );
    } finally {
      await f.attachment.close();
    }
  }
);

it('stops a capture that finishes starting after its view was replaced', async () => {
  const f = await fixture();
  const late = Promise.withResolvers<Awaited<ReturnType<BrowserPageView['startCapture']>>>();
  const stop = vi.fn(async () => {});
  try {
    f.blocked.resolve();
    f.startCapture.mockImplementationOnce(() => late.promise);
    f.switchView();
    await vi.waitFor(() => expect(f.startCapture).toHaveBeenCalledTimes(2));
    const latest = f.switchView();
    late.resolve({ stop });
    await f.acknowledgeView(latest);
    expect(stop).toHaveBeenCalledOnce();
    expect(f.frames.map(({ viewVersion }) => viewVersion)).toEqual([1, latest]);
    expect(f.failed).not.toHaveBeenCalled();
  } finally {
    late.resolve({ stop });
    await f.attachment.close();
  }
});

it('keeps tab selection responsive and ignores a late mode reload failure from another page', async () => {
  const f = await fixture();
  const pending = Promise.withResolvers<void>();
  const tabId = randomUUID();
  try {
    f.setPageMode.mockImplementationOnce(async (_version, _mode, track) => {
      track!(pending.promise, { ...f.page } as BrowserPageView);
    });
    f.blocked.resolve();
    f.attachment.receive({ type: 'page.mode', viewVersion: 1, mode: 'mobile' });
    f.attachment.receive({ type: 'tab.select', tabId });
    await vi.waitFor(() => expect(f.select).toHaveBeenCalledExactlyOnceWith(tabId));
    expect(f.setPageMode).toHaveBeenCalledWith(1, 'mobile', expect.any(Function));
    pending.reject(new Error('BROWSER_NAVIGATION_FAILED'));
    await pending.promise.catch(() => {});
    expect(f.sendControl).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command.failed' })
    );
  } finally {
    pending.resolve();
    await f.attachment.close();
  }
});

it('allows a new address and tab selection before navigation commits', async () => {
  const pending = Promise.withResolvers<void>();
  const navigate = vi.fn(async (_address: string) => {}).mockReturnValueOnce(pending.promise);
  const f = await fixture({ resize: async () => {}, navigate });
  const tabId = randomUUID();
  try {
    f.blocked.resolve();
    for (const address of ['https://example.test/slow', 'https://example.test/next'])
      f.attachment.receive({ type: 'navigate', address, viewVersion: 1 });
    f.attachment.receive({ type: 'tab.select', tabId });
    await vi.waitFor(() => expect(f.select).toHaveBeenCalledExactlyOnceWith(tabId));
    expect(navigate.mock.calls.flat()).toEqual([
      'https://example.test/slow',
      'https://example.test/next'
    ]);
    pending.reject(new Error('BROWSER_NAVIGATION_FAILED'));
    await pending.promise.catch(() => {});
    expect(f.sendControl).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command.failed' })
    );
    navigate.mockRejectedValueOnce(new Error('BROWSER_NAVIGATION_FAILED'));
    f.attachment.receive({
      type: 'navigate',
      address: 'https://example.test/error',
      viewVersion: 1
    });
    await vi.waitFor(() =>
      expect(f.sendControl).toHaveBeenCalledWith({
        type: 'command.failed',
        code: 'BROWSER_NAVIGATION_FAILED'
      })
    );
  } finally {
    pending.resolve();
    await f.attachment.close();
  }
});

it.each(['none', 'geometry', 'target', 'target closes', 'resize fails'])(
  'waits for the viewport and rechecks the navigation target (change: %s)',
  async (changed) => {
    const applied = Promise.withResolvers<void>();
    const latestApplied = Promise.withResolvers<void>();
    const resize = vi.fn(async () => {});
    const navigate = vi.fn(async () => {});
    const { attachment, blocked, nextView, setViewport, sendControl } = await fixture({
      resize,
      navigate
    });
    try {
      resize.mockClear();
      resize.mockImplementationOnce(() => applied.promise);
      attachment.receive({ type: 'navigate', address: 'https://example.test/', viewVersion: 1 });
      blocked.resolve();
      await vi.waitFor(() => expect(resize).toHaveBeenCalledExactlyOnceWith(size));
      expect(navigate).not.toHaveBeenCalled();
      const switched = changed === 'target' || changed === 'target closes';
      if (switched) {
        await nextView();
        attachment.receive({
          type: 'navigate',
          address: 'https://example.test/next',
          viewVersion: 2
        });
      }
      if (changed === 'geometry') {
        // Another attachment can change the shared size before capture catches up.
        const latestSize = { width: 721, height: 881 };
        setViewport(latestSize);
        resize.mockImplementationOnce(() => latestApplied.promise);
        applied.resolve();
        await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(latestSize));
        expect(navigate).not.toHaveBeenCalled();
        latestApplied.resolve();
      }
      if (changed === 'target closes' || changed === 'resize fails')
        applied.reject(new Error('Viewport update failed'));
      else applied.resolve();
      const failure = { type: 'command.failed', code: 'BROWSER_COMMAND_FAILED' };
      if (changed === 'resize fails') {
        await vi.waitFor(() => expect(sendControl).toHaveBeenCalledWith(failure));
        expect(navigate).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() =>
          expect(navigate).toHaveBeenCalledExactlyOnceWith(
            switched ? 'https://example.test/next' : 'https://example.test/'
          )
        );
        expect(sendControl).not.toHaveBeenCalledWith(failure);
      }
    } finally {
      applied.resolve();
      latestApplied.resolve();
      blocked.resolve();
      await attachment.close();
    }
  }
);

it('drains adjacent wheel deltas together without crossing direction, target, key or range boundaries', async () => {
  const { attachment, send, input, blocked } = await fixture();
  const wheel = (x: number, y: number) => ({ type: 'wheel', viewVersion: 1, x, y }) as const;
  const move = { type: 'move', viewVersion: 1, x: 30, y: 60 } as const;
  try {
    send(wheel(0, 1.5));
    send(wheel(2, 3));
    send(wheel(-1, 2));
    send(wheel(0, -4));
    send(move);
    send(wheel(0, -1));
    send(key('up'));
    send(wheel(0, -100));
    send(wheel(0, -65500));
    send(wheel(0, -35));
    blocked.resolve();
    await vi.waitFor(() => expect(input).toHaveBeenLastCalledWith(wheel(0, -65535)));
    expect(input.mock.calls.map(([action]) => action)).toEqual([
      key('down'),
      wheel(2, 4.5),
      wheel(-1, 2),
      wheel(0, -4),
      move,
      wheel(0, -1),
      key('up'),
      wheel(0, -100),
      wheel(0, -65535)
    ]);
  } finally {
    blocked.resolve();
    await attachment.close();
  }
});

it('keeps the attachment and wheel targets intact when alternating wheel input fills the queue', async () => {
  const { attachment, send, input, failed, blocked } = await fixture();
  try {
    for (let x = 1; x <= 100; x++) {
      send({ type: 'move', viewVersion: 1, x, y: 50 });
      send({ type: 'wheel', viewVersion: 1, x: 0, y: x % 2 ? x : -x });
    }
    send(key('up'));
    expect(failed).not.toHaveBeenCalled();
    blocked.resolve();
    await vi.waitFor(() => expect(input).toHaveBeenLastCalledWith(key('up')));
    expect(input.mock.calls.map(([action]) => action)).toEqual([
      key('down'),
      ...Array.from({ length: 100 }, (_, i) => i + 1).flatMap((x) => [
        { type: 'move', viewVersion: 1, x, y: 50 },
        { type: 'wheel', viewVersion: 1, x: 0, y: x % 2 ? x : -x }
      ]),
      key('up')
    ]);
  } finally {
    blocked.resolve();
    await attachment.close();
  }
});

it.each([
  { limit: 256, action: { type: 'wheel', viewVersion: 1, x: 0, y: 1 } as const },
  { limit: 64, action: { type: 'text', viewVersion: 1, text: 'a' } as const }
])('bounds the $action.type backlog to $limit commands', async ({ action, limit }) => {
  const { attachment, send, failed, blocked } = await fixture();
  try {
    for (let i = 0; i < limit; i++) send(action);
    expect(failed).not.toHaveBeenCalled();
    send(action);
    expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_COMMAND_QUEUE_FULL');
  } finally {
    blocked.resolve();
    await attachment.close();
  }
});

it('reclaims stale input budget immediately on a view change while Chromium is still busy', async () => {
  const { attachment, send, input, failed, blocked, nextView, releaseInput } = await fixture();
  try {
    for (let i = 0; i < 256; i++) send({ type: 'wheel', viewVersion: 1, x: 0, y: 1 });
    await nextView();
    const current = { type: 'wheel', viewVersion: 2, x: 0, y: 2 } as const;
    send(current);
    expect(failed).not.toHaveBeenCalled();
    blocked.resolve();
    await vi.waitFor(() => expect(input).toHaveBeenLastCalledWith(current));
    expect(input.mock.calls).toEqual([[key('down')], [current]]);
    expect(releaseInput).toHaveBeenCalledWith(new Set(['Shift']), new Set(), false);
  } finally {
    blocked.resolve();
    await attachment.close();
  }
});

it('releases the input hold if a page operation fails while a key is down', async () => {
  const { attachment, send, input, blocked, failed, releaseInput, sendControl } = await fixture();
  try {
    input.mockRejectedValueOnce(new Error('Chromium input failed'));
    send({ type: 'move', viewVersion: 1, x: 20, y: 30 });
    blocked.resolve();
    await vi.waitFor(() => expect(releaseInput).toHaveBeenCalledOnce());
    expect(releaseInput).toHaveBeenCalledWith(new Set(['Shift']), new Set(), false);
    await vi.waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: 'command.failed',
        code: 'BROWSER_COMMAND_FAILED'
      })
    );
    expect(failed).not.toHaveBeenCalled();
  } finally {
    blocked.resolve();
    await attachment.close();
  }
});

it('does not renew the browser for acknowledgements or stale input', async () => {
  const { attachment, activity, blocked, send, input } = await fixture();
  try {
    activity.mockClear();
    attachment.receive({ type: 'ack', sequence: 1 });
    attachment.receive({ type: 'agent.activity.observe' });
    send({ type: 'wheel', viewVersion: 2, x: 0, y: 1 });
    const live = { type: 'wheel', viewVersion: 1, x: 0, y: 1 } as const;
    send(live);
    blocked.resolve();
    await vi.waitFor(() => expect(input).toHaveBeenLastCalledWith(live));
    expect(activity).toHaveBeenCalledOnce();
  } finally {
    blocked.resolve();
    await attachment.close();
  }
});

it('adds only the current page and releases the bookmark subscription on detach', async () => {
  const db = new NodeDatabase(':memory:', 'node');
  const { attachment, tabs, blocked, sendControl } = await fixture();
  const bookmarks = new BrowserBookmarks(db.raw, { userId: 1, workspaceId: 'scope' });
  const url = 'https://example.test/';
  Object.assign(tabs, {
    bookmarks,
    addBookmark: BrowserTabs.prototype.addBookmark,
    snapshot: () => ({ viewVersion: 1, activeId, tabs: [{ id: activeId, url, title: 'Page' }] })
  });
  try {
    blocked.resolve();
    attachment.receive({ type: 'bookmarks.observe' });
    attachment.receive({ type: 'bookmark.add', url, viewVersion: 2 });
    attachment.receive({ type: 'bookmark.add', url: url + 'changed', viewVersion: 1 });
    attachment.receive({ type: 'bookmark.add', url, viewVersion: 1 });
    await vi.waitFor(() => expect(bookmarks.list()).toHaveLength(1));
    expect(
      sendControl.mock.calls.filter(([event]) => event.type === 'command.failed')
    ).toHaveLength(2);
    const items = bookmarks.list();
    expect(items[0]).toMatchObject({ url, title: 'Page' });
    expect(sendControl).toHaveBeenCalledWith({ type: 'bookmarks', items });
    attachment.receive({ type: 'bookmark.remove', id: items[0]!.id });
    await vi.waitFor(() => expect(bookmarks.list()).toEqual([]));
    await attachment.close();
    sendControl.mockClear();
    bookmarks.add(url, 'Later');
    expect(sendControl).not.toHaveBeenCalled();
  } finally {
    await attachment.close();
    db.close();
  }
});

it('releases the bookmark subscription when the initial list cannot be sent', async () => {
  const { attachment, tabs, blocked, sendControl, failed } = await fixture();
  const release = vi.fn();
  Object.assign(tabs, {
    bookmarks: {
      observe(send: (items: []) => void) {
        send([]);
        return release;
      }
    }
  });
  sendControl.mockImplementation((event) => {
    if (event.type === 'bookmarks') throw new Error('Transport closed');
  });
  blocked.resolve();
  attachment.receive({ type: 'bookmarks.observe' });
  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith('BROWSER_FRAME_TRANSPORT_FAILED'));
  await attachment.close();
  expect(release).toHaveBeenCalledOnce();
});

it('keeps publishing to other clients when a subscribed transport fails', async () => {
  const { attachment, tabs, blocked, sendControl, failed } = await fixture();
  const db = new NodeDatabase(':memory:', 'node');
  const bookmarks = new BrowserBookmarks(db.raw, { userId: 1, workspaceId: 'scope' });
  Object.assign(tabs, { bookmarks });
  try {
    blocked.resolve();
    attachment.receive({ type: 'bookmarks.observe' });
    attachment.receive({ type: 'bookmarks.observe' });
    await vi.waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({ type: 'bookmarks', items: [] })
    );
    const other = vi.fn();
    bookmarks.observe(other);
    sendControl.mockImplementation((event) => {
      if (event.type === 'bookmarks') throw new Error('Transport closed');
    });
    bookmarks.add('https://example.test/', 'Page');
    expect(failed).toHaveBeenCalledOnce();
    expect(other).toHaveBeenLastCalledWith(bookmarks.list());
    bookmarks.remove(bookmarks.list()[0]!.id);
    expect(other).toHaveBeenLastCalledWith([]);
    expect(sendControl.mock.calls.filter(([event]) => event.type === 'bookmarks')).toHaveLength(2);
  } finally {
    await attachment.close();
    db.close();
  }
});
