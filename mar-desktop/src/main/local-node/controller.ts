import { app, clipboard, dialog } from 'electron';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { createManager } from './manager.ts';
import { windows } from './windows.ts';
import { registration } from './server.ts';
import { serverRoot } from '../policy.ts';
import type { Command, NodeView } from '../../local-node.ts';
import { installationLog, type NodeLabels } from '../../node-labels.ts';

/** Only an authenticated local window can submit commands; the remote bridge is open-only. */
export function localNodes(
  current: Parameters<typeof registration>[0],
  labels: NodeLabels,
  changed: () => void
) {
  const root = join(app.getPath('userData'), 'local-nodes', 'instances');
  const available =
    process.platform === 'win32' && process.arch === 'x64' && !process.env.MAR_TEST_RUN_ID;
  const native = available ? windows(root) : undefined;
  const manager = native
    ? createManager({ root, ...native, ...registration(current, native.task), changed })
    : undefined;
  let ready: Promise<void> | undefined;
  const server = () => (current().address ? serverRoot(current().address).href : '');
  function view(): NodeView {
    return { items: manager?.list() ?? [], available, server: server(), machine: hostname() };
  }
  async function ask(message: string, detail: string, button: string) {
    return (
      (
        await dialog.showMessageBox({
          type: 'warning',
          buttons: [labels.back, button],
          defaultId: 0,
          cancelId: 0,
          message,
          detail
        })
      ).response === 1
    );
  }
  async function command(c: Command): Promise<NodeView> {
    if (!manager) return view();
    try {
      const loaded = !!ready;
      await (ready ??= manager.restore().catch((error) => {
        ready = undefined;
        throw error;
      }));
      if (c.kind === 'pick') {
        const result = await dialog.showOpenDialog({
          properties: ['openDirectory', 'createDirectory']
        });
        return { ...view(), directory: result.filePaths[0] };
      }
      if (c.kind === 'refresh' && loaded) await manager.refresh();
      if (c.kind === 'install') {
        const x = c.selection;
        if (!x.server || x.server !== server()) throw Error('SERVER_CHANGED');
        const existing = manager.list().some((r) => r.server === x.server);
        if (
          !(await ask(
            x.admin ? labels.adminWarning : labels.install,
            [x.name, x.server, existing ? labels.duplicate : '', labels.trust]
              .filter(Boolean)
              .join('\n'),
            labels.install
          ))
        )
          return view();
        const created = await manager.install(x);
        return { ...view(), created };
      }
      if (c.kind === 'settings') {
        const row = manager.list().find((r) => r.id === c.id);
        if (!row) throw Error('MISSING_INSTANCE');
        if (
          c.settings.roots !== undefined &&
          !(await ask(
            labels.edit,
            [row.name, row.server, labels.restartHint, ...c.settings.roots].join('\n'),
            labels.save
          ))
        )
          return view();
        await manager.configure(row.id, c.settings);
        return { ...view(), saved: true };
      }
      if (c.kind === 'action' || c.kind === 'copy') {
        const row = manager.list().find((r) => r.id === c.id);
        if (!row) throw Error('MISSING_INSTANCE');
        if (c.kind !== 'action')
          clipboard.writeText(
            row.history.map((entry) => installationLog(entry, labels)).join('\n')
          );
        else {
          if (
            ['stop', 'restart', 'repair', 'remove'].includes(c.action) &&
            !(await ask(
              labels[c.action],
              row.name +
                '\n' +
                row.server +
                '\n' +
                (c.action === 'remove'
                  ? [labels.removeHint, c.erase ? labels.erase : '', c.remote ? labels.remote : '']
                      .filter(Boolean)
                      .join('\n')
                  : labels.interrupt),
              labels[c.action]
            ))
          )
            return view();
          await manager.action(row.id, c.action, c.erase, c.remote);
        }
      }
      return view();
    } catch {
      return { ...view(), error: true };
    }
  }
  return { command, view, busy: () => manager?.busy() ?? false };
}
