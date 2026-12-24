import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { WorkbenchOperatorControl } from '../../../mar-node/src/service/workbench-operator.js';
import { createEnvelope } from '../../../packages/protocol/src/index.js';
/** Synthetic resources only. Real CLI, IPC, Vue authorization, Host and document actions. */
export async function attachOperator(page: Page, workspace: string) {
  const bindingId = randomUUID(),
    appId = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    broken = randomUUID(),
    js = randomUUID();
  const control = new WorkbenchOperatorControl((frame) => {
    void page.evaluate(
      (data) =>
        (window as unknown as { dispatchOperator: (v: unknown) => void }).dispatchOperator(data),
      { type: frame.type, ...(frame.payload as object) }
    );
  });
  const files = new Map<string, string>([
    [first, '#sample{color:#123456}'],
    [second, '#sample{color:#256245}'],
    [broken, 'export default function(){throw Error("ACTIVATION_FAILED")}'],
    [
      js,
      `export default ({signal,workbench})=>{document.body.dataset.sample=workbench.getState().page;signal.addEventListener('abort',()=>delete document.body.dataset.sample)}`
    ]
  ]);
  await page.route('**/api/**', async (route) => {
    const r = route.request(),
      path = new URL(r.url()).pathname;
    const ok = (json: unknown) => route.fulfill({ json });
    if (path === '/api/experimental/apps')
      return ok({ items: [{ appId, canManage: true, draft: { name: 'Test' }, published: null }] });
    if (path === '/api/workbench/operator') {
      control.handle(
        createEnvelope('operator.bind', { bindingId, userId: 1, target: r.postDataJSON().target })
      );
      return ok({ bindingId });
    }
    if (path.endsWith('/reply')) {
      control.handle(createEnvelope('operator.result', r.postDataJSON()));
      return route.fulfill({ status: 204 });
    }
    if (path.includes('/extension-preview/') && r.method() === 'POST') {
      const { snapshotId } = r.postDataJSON();
      if (!files.has(snapshotId)) return route.fulfill({ status: 403 });
      return ok({
        entry: [first, second].includes(snapshotId) ? 'theme.css' : 'extension.js',
        name: 'Sample'
      });
    }
    if (path.includes('/extensions/'))
      return route.fulfill({
        body: files.get(path.split('/').at(-3)!)!,
        contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript'
      });
    if (path.endsWith('/' + bindingId))
      control.handle(createEnvelope('operator.stop', { bindingId }));
    return route.fulfill({ status: 204 });
  });
  async function acquire() {
    const lease = await control.local(1, 'example', 'sample', randomUUID(), workspace);
    if (!lease) throw Error('NOT_BOUND');
    const env = { ...lease.environment, PATH: lease.environment.PATH + ':' + process.env['PATH'] };
    return {
      env,
      close: lease.close,
      async cli(...args: string[]) {
        const { stdout } = await promisify(execFile)('mar-workbench', args, {
          env,
          cwd: workspace,
          timeout: 12000
        });
        return JSON.parse(stdout);
      }
    };
  }
  return { appId, first, second, broken, js, control, acquire };
}
