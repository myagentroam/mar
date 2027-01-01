import { app, clipboard, dialog } from 'electron';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { createManager, RegistrationReadOnly } from './manager.ts';
import { windows } from './windows.ts';
import { registration } from './server.ts';
import { serverRoot } from '../policy.ts';
import type {
  Command,
  NodeView,
  NodeConfirmation,
  InstallOwners,
  OwnerOption
} from '../../local-node.ts';
import { installationLog, type NodeLabels } from '../../node-labels.ts';

/** Only an authenticated local window can submit commands; the remote bridge is open-only. */
export function localNodes(
  current: Parameters<typeof registration>[0],
  labels: NodeLabels,
  changed: () => void,
  completed: (server: string, success: boolean) => void
) {
  const root = join(app.getPath('userData'), 'local-nodes', 'instances');
  const available =
    process.platform === 'win32' && process.arch === 'x64' && !process.env.MAR_TEST_RUN_ID;
  const native = available ? windows(root) : undefined;
  const remote = native && registration(current);
  let directoryRevision = 0;
  function resetOwners() {
    directoryRevision++;
    choices = undefined;
  }
  let choices: (InstallOwners & { server: string }) | undefined;
  const manager =
    native && remote
      ? createManager({ root, ...native, ...remote, changed, completed })
      : undefined;
  let ready: Promise<void> | undefined;
  const server = () => (current().address ? serverRoot(current().address).href : '');
  function view(): NodeView {
    return { items: manager?.list() ?? [], available, server: server(), machine: hostname() };
  }
  async function command(
    c: Command,
    confirm: (request: NodeConfirmation) => Promise<boolean>
  ): Promise<NodeView> {
    const ask = (title: string, detail: string, button: string, danger = false) =>
      confirm({ title, detail, button, danger });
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
      if (c.kind === 'owners' && remote) {
        const address = server();
        resetOwners();
        const revision = directoryRevision;
        const owners = await remote.owners(address);
        if (revision !== directoryRevision || server() !== address) throw Error('SERVER_CHANGED');
        choices = { ...owners, server: address };
        return { ...view(), owners };
      }
      if (c.kind === 'install') {
        const x = c.selection;
        const revision = directoryRevision;
        if (!x.server || x.server !== server()) throw Error('SERVER_CHANGED');
        // Confirm only a choice from the directory shown to this account. The server
        // authorizes the actual grant when issuing the one-time registration token.
        if (!choices || choices.server !== x.server || choices.userId !== c.userId)
          throw Error('ACCOUNT_CHANGED');
        function path(options: OwnerOption[]): string | undefined {
          for (const option of options) {
            if (option.value === x.ownerOrganizationId) return option.label;
            const child = path(option.children);
            if (child) return option.label + ' / ' + child;
          }
        }
        const owner =
          x.ownerOrganizationId === undefined ? labels.personal : path(choices.organizations);
        if (!owner) throw Error('INVALID_OWNER');
        const description =
          x.ownerOrganizationId === undefined
            ? owner
            : [labels.organization, owner, '#' + x.ownerOrganizationId].join(' · ');
        const existing = manager.list().some((r) => r.server === x.server);
        if (
          !(await ask(
            labels.install,
            [
              x.name,
              x.server,
              choices.username,
              labels.owner + ': ' + description,
              existing ? labels.duplicate : '',
              x.admin ? labels.adminWarning : '',
              labels.trust
            ]
              .filter(Boolean)
              .join('\n'),
            labels.install
          ))
        )
          return { ...view(), cancelled: true };
        if (revision !== directoryRevision || server() !== x.server) throw Error('SERVER_CHANGED');
        const created = await manager.install(x, c.userId);
        return { ...view(), created };
      }
      if (c.kind === 'settings') {
        const row = manager.list().find((r) => r.id === c.id);
        if (!row) throw Error('MISSING_INSTANCE');
        if (
          (c.settings.roots !== undefined || c.settings.admin !== undefined) &&
          !(await ask(
            labels.edit,
            [
              row.name,
              row.server,
              row.username,
              c.settings.admin === undefined
                ? ''
                : c.settings.admin
                  ? labels.adminWarning
                  : labels.standard,
              labels.restartHint,
              ...(c.settings.roots ?? [])
            ]
              .filter(Boolean)
              .join('\n'),
            labels.save
          ))
        )
          return { ...view(), cancelled: true };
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
              c.action === 'remove' ? labels.removeTitle : labels[c.action],
              row.name +
                '\n' +
                row.server +
                '\n' +
                (c.action === 'remove'
                  ? [labels.removeHint, c.erase ? labels.erase : '', c.remote ? labels.remote : '']
                      .filter(Boolean)
                      .join('\n')
                  : labels.interrupt),
              labels[c.action],
              c.action === 'remove'
            ))
          )
            return { ...view(), cancelled: true };
          await manager.action(row.id, c.action, c.erase, c.remote);
        }
      }
      return view();
    } catch (error) {
      return { ...view(), error: true, readOnly: error instanceof RegistrationReadOnly };
    }
  }
  return { command, view, resetOwners, busy: () => manager?.busy() ?? false };
}
