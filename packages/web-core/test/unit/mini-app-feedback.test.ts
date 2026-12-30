import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Management from '../../src/view/mini-apps/MiniAppManagement.vue?unit-render';
import Operation from '../../src/view/mini-apps/MiniAppOperation.vue?unit-render';
import { reactive, shallowRef } from 'vue';
import Shares from '../../src/view/mini-apps/MiniAppShares.vue?unit-render';
import Settings from '../../src/view/mini-apps/MiniAppSettings.vue?unit-render';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';
import { i18n } from '../../src/service/locale-preference-service.js';
import { apiErrorFromResponse } from '../../src/util/api-error.js';
const app = {
  appId: 'demo',
  draft: { name: 'Demo' },
  organizationId: null,
  canManage: true,
  canShare: true,
  enabled: true,
  publishedSnapshotId: 'one',
  published: { app: { entry: 'index.html' }, name: 'Demo' }
};
const grant = { id: 'one', password: 'sample-code', expiresAt: 2000000000000, publicAccess: false };
const remove = vi.fn();
const confirm = vi.hoisted(() => vi.fn());
const draftFile = vi.fn(),
  importZip = vi.fn();
const request = vi.fn(),
  refresh = vi.fn(),
  apps = shallowRef([app]);
const feedback = vi.hoisted(() => vi.fn());
vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: feedback }));
vi.mock('../../src/service/message-box-service.js', () => ({
  MarMessageBox: {
    confirm
  }
}));
vi.mock('../../src/service/mini-apps/mini-app-catalog-service.js', () => ({
  useMiniAppCatalog: () => ({
    apps,
    remove,
    managed: shallowRef([]),
    enterprise: shallowRef(false),
    ownerLabel: () => 'Personal',
    loading: shallowRef(false),
    error: shallowRef(),
    destinationsReady: shallowRef(true),
    refreshManagement: refresh,
    reloadManagement: refresh,
    http: { request },
    draftFile,
    importZip,
    managedOptions: shallowRef([]),
    refresh,
    reconcile: refresh
  })
}));
const locale = i18n.global.locale.value;
afterEach(() => {
  vi.unstubAllGlobals();
  i18n.global.locale.value = locale;
});
beforeEach(() => {
  vi.stubGlobal('location', { origin: 'https://example.test' });
  draftFile.mockReset();
  importZip.mockReset();
  remove.mockReset();
  confirm
    .mockReset()
    .mockImplementation(
      async (_: unknown, __: unknown, options: { submit?: () => Promise<void> }) =>
        options.submit?.()
    );
  request.mockReset();
  refresh.mockReset();
  feedback.mockClear();
  apps.value = [app];
  i18n.global.locale.value = 'en-US';
});
function button(view: ReturnType<typeof renderComponent>, name: string) {
  return view.findAll('MarButton').find((n) => textContent(n).trim() === name)!;
}
it('publishes the issued link immediately and closes when sharing access is lost', async () => {
  const pending = Promise.withResolvers<unknown>();
  request
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce(grant)
    .mockReturnValue(pending.promise);
  const close = vi.fn();
  const view = renderComponent(Shares, { app, onClose: close });
  try {
    await flushComponent();
    const saving = trigger(button(view, 'Create link'), 'onClick');
    await flushComponent();
    expect(textContent(view.root)).toContain(grant.password);
    expect(feedback).toHaveBeenCalledWith('Link created', 'success');
    apps.value = [{ ...app, canShare: false }];
    await flushComponent();
    expect(close).toHaveBeenCalledOnce();
    pending.resolve({ items: [] });
    await saving;
  } finally {
    pending.resolve({ items: [] });
    view.unmount();
  }
});
it('never removes a link on rejected revocation or substitutes a read error', async () => {
  request
    .mockResolvedValueOnce({ items: [grant] })
    .mockRejectedValueOnce(new Error('Rejected'))
    .mockRejectedValue(new Error('Offline'));
  const view = renderComponent(Shares, { app });
  try {
    await flushComponent();
    await trigger(button(view, 'Revoke'), 'onClick');
    expect(textContent(view.root)).toContain(grant.password);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});
it('retries a failed share list without repeating writes', async () => {
  request.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ items: [grant] });
  const view = renderComponent(Shares, { app });
  try {
    await flushComponent();
    await trigger(button(view, 'Retry'), 'onClick');
    expect(textContent(view.root)).toContain(grant.password);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
  }
});
it('retires shares after access denial', async () => {
  request.mockRejectedValueOnce(apiErrorFromResponse({}, 403));
  const close = vi.fn();
  const view = renderComponent(Shares, { app, onClose: close });
  try {
    await flushComponent();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});
it('closes defaults before the catalog read settles', async () => {
  const pending = Promise.withResolvers<void>();
  refresh.mockReturnValue(pending.promise);
  request
    .mockResolvedValueOnce({
      items: [],
      retained: [],
      defaultEnabled: true,
      externalSharing: false
    })
    .mockResolvedValueOnce({});
  const close = vi.fn();
  const view = renderComponent(Settings, { app, defaults: true, draft: false, onClose: close });
  try {
    await flushComponent();
    const save = trigger(button(view, 'Save'), 'onClick');
    await flushComponent();
    expect(close).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledWith('App settings saved', 'success');
    expect(refresh).toHaveBeenCalledOnce();
    pending.resolve();
    await save;
  } finally {
    pending.resolve();
    view.unmount();
  }
});
it('removes a confirmed revocation without a second grant read', async () => {
  request.mockResolvedValueOnce({ items: [grant] }).mockResolvedValueOnce(undefined);
  const view = renderComponent(Shares, { app });
  try {
    await flushComponent();
    await trigger(button(view, 'Revoke'), 'onClick');
    expect(textContent(view.root)).not.toContain(grant.password);
    expect(request).toHaveBeenCalledTimes(2);
    expect(feedback).toHaveBeenCalledWith('Link revoked', 'success');
  } finally {
    view.unmount();
  }
});
it('closes default settings if only personal use remains', async () => {
  request.mockResolvedValueOnce({
    items: [],
    retained: [],
    defaultEnabled: true,
    externalSharing: false
  });
  const close = vi.fn();
  const view = renderComponent(Settings, { app, defaults: true, draft: false, onClose: close });
  try {
    await flushComponent();
    apps.value = [{ ...app, canManage: false }];
    await flushComponent();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});

it.each(['closed', 'revoked', 'allowed'])(
  'rechecks the copy destination after draft download: %s',
  async (phase) => {
    const file = Promise.withResolvers<File>();
    draftFile.mockReturnValue(file.promise);
    const props = reactive({ app, kind: 'copy', managed: [7, 8], writable: true });
    const view = renderComponent(Operation, props);
    try {
      await flushComponent();
      const saving = trigger(button(view, 'Copy to organization'), 'onClick');
      await flushComponent();
      expect(draftFile).toHaveBeenCalledOnce();
      if (phase === 'closed') view.unmount();
      if (phase === 'revoked') props.managed = [8];
      await flushComponent();
      file.resolve(new File(['test'], 'app.zip'));
      await saving;
      if (phase === 'allowed')
        expect(importZip).toHaveBeenCalledWith(expect.any(File), undefined, 7, expect.any(String));
      else {
        expect(importZip).not.toHaveBeenCalled();
        expect(feedback).not.toHaveBeenCalled();
      }
    } finally {
      if (phase !== 'closed') view.unmount();
    }
  }
);

it.each([true, false])(
  'binds a pending deletion to the management grant: allowed=%s',
  async (allowed) => {
    const pending = Promise.withResolvers<void>();
    confirm.mockReturnValueOnce(pending.promise);
    const view = renderComponent(Management, { request, writable: true });
    try {
      await flushComponent();
      const deletion = trigger(button(view, 'Delete'), 'onClick');
      await flushComponent();
      expect(confirm).toHaveBeenCalledOnce();
      apps.value = [{ ...app, canManage: allowed }];
      await flushComponent();
      pending.resolve();
      await deletion;
      expect(remove).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (!allowed) expect(confirm.mock.calls[0]![2].signal.aborted).toBe(true);
    } finally {
      pending.resolve();
      view.unmount();
    }
  }
);
it('keeps the submitted defaults stable during save and unlocks the draft on failure', async () => {
  const pending = Promise.withResolvers<unknown>();
  request
    .mockResolvedValueOnce({
      items: [],
      retained: [],
      defaultEnabled: true,
      externalSharing: false
    })
    .mockReturnValueOnce(pending.promise);
  const close = vi.fn();
  const view = renderComponent(Settings, { app, defaults: true, draft: false, onClose: close });
  try {
    await flushComponent();
    await trigger(view.findAll('input')[0]!, 'onChange', { currentTarget: { checked: false } });
    const save = trigger(button(view, 'Save'), 'onClick');
    await flushComponent();
    expect(view.findAll('MarForm')[0]!.props.disabled).toBe(true);
    pending.reject(new Error('Offline'));
    await save;
    expect(view.findAll('MarForm')[0]!.props.disabled).toBe(false);
    expect(view.findAll('input')[0]!.props.checked).toBe(false);
    expect(close).not.toHaveBeenCalled();
  } finally {
    pending.resolve({});
    view.unmount();
  }
});
it.each(['closed', 'denied', 'active'])(
  'binds external sharing confirmation to the active settings dialog: %s',
  async (phase) => {
    const pending = Promise.withResolvers<void>();
    confirm.mockReturnValueOnce(pending.promise);
    request
      .mockResolvedValueOnce({
        items: [],
        retained: [],
        defaultEnabled: true,
        externalSharing: true
      })
      .mockResolvedValueOnce({});
    const close = vi.fn();
    const view = renderComponent(Settings, { app, defaults: true, draft: false, onClose: close });
    try {
      await flushComponent();
      await trigger(view.findAll('input')[1]!, 'onChange', { currentTarget: { checked: false } });
      const save = trigger(button(view, 'Save'), 'onClick');
      await flushComponent();
      expect(confirm).toHaveBeenCalledOnce();
      if (phase === 'closed') view.unmount();
      if (phase === 'denied') {
        apps.value = [{ ...app, canManage: false }];
        await flushComponent();
        expect(close).toHaveBeenCalledOnce();
      }
      pending.resolve();
      await save;
      expect(request).toHaveBeenCalledTimes(phase === 'active' ? 2 : 1);
      if (phase !== 'active') {
        expect(feedback).not.toHaveBeenCalled();
        expect(confirm.mock.calls[0]![2].signal.aborted).toBe(true);
      }
    } finally {
      pending.resolve();
      if (phase !== 'closed') view.unmount();
    }
  }
);
it.each(['Create link', 'Revoke'])(
  'reports denied %s once and reconciles access after closing',
  async (action) => {
    const denied = apiErrorFromResponse({}, 403);
    request.mockResolvedValueOnce({ items: [grant] }).mockRejectedValueOnce(denied);
    const close = vi.fn();
    const view = renderComponent(Shares, { app, onClose: close });
    try {
      await flushComponent();
      await trigger(button(view, action), 'onClick');
      await flushComponent();
      expect(close).toHaveBeenCalledOnce();
      expect(textContent(view.root)).not.toContain(grant.password);
      expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'error', denied);
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  }
);
it('does not publish a late revocation denial after leaving the sharing dialog', async () => {
  const pending = Promise.withResolvers<void>();
  request.mockResolvedValueOnce({ items: [grant] }).mockReturnValueOnce(pending.promise);
  const close = vi.fn();
  const view = renderComponent(Shares, { app, onClose: close });
  await flushComponent();
  const revoke = trigger(button(view, 'Revoke'), 'onClick');
  await flushComponent();
  view.unmount();
  pending.reject(apiErrorFromResponse({}, 403));
  await revoke;
  expect(request).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
  expect(feedback).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});
it.each(['load', 'save'])('reconciles denied settings %s with one error', async (phase) => {
  const denied = apiErrorFromResponse({}, 403);
  if (phase === 'save')
    request.mockResolvedValueOnce({
      items: [],
      retained: [],
      defaultEnabled: true,
      externalSharing: false
    });
  request.mockRejectedValueOnce(denied);
  const close = vi.fn();
  const view = renderComponent(Settings, { app, defaults: true, draft: false, onClose: close });
  try {
    await flushComponent();
    if (phase === 'save') await trigger(button(view, 'Save'), 'onClick');
    expect(close).toHaveBeenCalledOnce();
    expect(feedback).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'error', denied);
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});
