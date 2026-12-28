import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { nativeNotifications } from '../src/main/native-notifications.ts';

test('Windows notifications are scoped to the granted, unfocused workbench and its document', () => {
  const shown = [],
    actions = [];
  class Toast extends EventEmitter {
    static handleActivation(callback) {
      Toast.activate = callback;
    }
    constructor(options) {
      super();
      this.title = options.title;
      this.body = options.body;
      this.id = options.id ?? 'toast-' + shown.length;
    }
    static isSupported() {
      return true;
    }
    show() {
      shown.push(this);
    }
    close() {
      actions.push('close');
    }
  }
  const address = 'https://example.test/console';
  let url = address;
  let focused = true;
  const web = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(),
    mainFrame: {},
    getURL: () => url,
    isFocused: () => focused,
    send: (channel, id) => actions.push([channel, id])
  });
  const grant = { granted: false };
  const win = {
    webContents: web,
    isFocused: () => focused,
    isDestroyed: () => false,
    isMinimized: () => !focused,
    restore: () => actions.push('restore'),
    show: () => actions.push('show'),
    focus: () => actions.push('focus')
  };
  nativeNotifications(win, address, grant, Toast);
  const send = (id, senderFrame = web.mainFrame) =>
    web.ipc.emit('desktop:notification', { senderFrame }, id, 'Title', 'Body');
  focused = false;
  send(1);
  grant.granted = true;
  focused = true;
  send(1);
  focused = false;
  send(1, {});
  url = 'https://other.test/console';
  send(1);
  assert.equal(shown.length, 0);
  url = address;
  send(1);
  send(1);
  assert.equal(shown.length, 1);
  shown[0].emit('click');
  assert.deepEqual(actions, ['restore', 'show', 'focus', ['desktop:notification-click', 1]]);
  send(2);
  web.ipc.emit('desktop:notification', { senderFrame: web.mainFrame }, 2);
  shown[1].emit('click');
  send(3);
  web.emit('did-navigate');
  shown[2].emit('click');
  assert.deepEqual(actions.slice(4), ['close', 'close']);
  // A fresh preload restarts its IDs before Windows finishes dismissing the previous toast.
  send(3);
  shown[2].emit('close');
  shown[3].emit('click');
  assert.deepEqual(actions.at(-1), ['desktop:notification-click', 3]);
  web.ipc.emit(
    'desktop:notification',
    { senderFrame: web.mainFrame },
    4,
    'A & B',
    '</text>\u0000<action>'
  );
  const persisted = shown[4];
  persisted.emit('close', { reason: 'timedOut' });
  const before = actions.length;
  const launch = persisted.toastXml?.match(/<toast launch="([^"]+)"/)?.[1];
  assert.equal(launch, 'type=click&amp;tag=' + persisted.id);
  assert.ok(persisted.toastXml.includes('<text>A &amp; B</text>'));
  assert.ok(persisted.toastXml.includes('&lt;/text&gt;'));
  assert.ok(
    !persisted.toastXml.includes('<action>') && !persisted.toastXml.includes(String.fromCharCode(0))
  );
  Toast.activate({ type: 'click', arguments: launch.replaceAll('&amp;', '&') });
  assert.equal(actions.length, before + 4);
  persisted.emit('click');
  assert.deepEqual(actions.slice(before), [
    'restore',
    'show',
    'focus',
    ['desktop:notification-click', 4]
  ]);
  send(5);
  web.emit('did-navigate');
  const after = actions.length;
  Toast.activate({ type: 'click', arguments: 'tag=' + shown[5].id });
  assert.equal(actions.length, after);
  send(6);
  web.emit('did-navigate-in-page', {}, address + '#settings', true);
  web.emit('did-navigate-in-page', {}, 'https://example.test/share/test', false);
  assert.equal(actions.length, after);
  web.emit('did-navigate-in-page', {}, 'https://example.test/share/test', true);
  assert.deepEqual(actions.slice(after), ['close']);
  shown[6].emit('click');
  assert.equal(actions.length, after + 1);
});
