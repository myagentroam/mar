import { notifyPaletteChange } from '../../src/service/theme-preference-service.js';
window.addEventListener('fixture-palette', notifyPaletteChange);
import { ApiError } from '../../src/util/api-error.js';
import { createMiniAppLocalStorage } from '../../src/service/mini-apps/mini-app-local-storage.js';
import { mountMiniAppFrame } from '../../src/service/mini-apps/mini-app-frame-host.js';
const storage = createMiniAppLocalStorage({
  preferences: () => localStorage,
  drafts: () => sessionStorage,
  maxDraftKeys: 4,
  maxValueBytes: 1024
});
let instance: ReturnType<typeof mountMiniAppFrame> | undefined;
const [open, close] = document.querySelectorAll('button');
open!.onclick = () => {
  const queries = new Map<string, number>();
  instance ??= mountMiniAppFrame(document.querySelector('main')!, {
    focusFrom: document.activeElement,
    entry: document.querySelector('main')!.dataset.entry!,
    bridgeId: document.querySelector('main')!.dataset.bridge!,
    title: 'Test',
    onReady:
      location.search === '?widget'
        ? () => {
            document.body.dataset.ready = 'true';
          }
        : undefined,
    remote: async (method, id) => {
      if (method !== 'agent.get') throw Error('Unexpected write');
      const count = (queries.get(id) ?? 0) + 1;
      queries.set(id, count);
      document.body.dataset.queries = String(count);
      if (id === 'expired') throw new ApiError('APP_RECEIPT_EXPIRED', 'Expired');
      if (count === 1 && id === 'lost') throw new ApiError('NETWORK_UNAVAILABLE', 'Offline');
      if (count <= (id === 'late' ? 3 : 1))
        throw new ApiError('APP_REQUEST_NOT_FOUND', 'Not yet registered');
      return { requestId: id, count };
    },
    dismiss: () => close!.click(),
    local: storage.open({ userId: '1', appId: 'app', source: 'published' }),
    onFailure: (code) => (document.body.dataset.error = code)
  });
};
close!.onclick = async () => {
  await instance?.close();
  instance = undefined;
};
