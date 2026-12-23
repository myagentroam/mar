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
  instance ??= mountMiniAppFrame(document.querySelector('main')!, {
    entry: document.querySelector('main')!.dataset.entry!,
    bridgeId: document.querySelector('main')!.dataset.bridge!,
    title: 'Test',
    dismiss: () => close!.click(),
    local: storage.open({ userId: '1', appId: 'app', source: 'published' }),
    onFailure: (code) => (document.body.dataset.error = code)
  });
};
close!.onclick = async () => {
  await instance?.close();
  instance = undefined;
};
