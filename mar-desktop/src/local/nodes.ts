import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarCascader } from '@myagentroam/mar-ui/cascader';
import { marUiLocaleKey, type MarUiLocale } from '@myagentroam/mar-ui/locale';
import { MarInput } from '@myagentroam/mar-ui/input';
import { tooltips } from './tooltips.ts';
import { Fragment, h, provide, render, shallowRef, type VNode } from 'vue';
import { MarIcon, type MarIconName } from '@myagentroam/mar-ui/icons';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  canRetry,
  type NodeConfirmation,
  type Command,
  type Action,
  type Instance,
  type NodeView,
  type InstallOwners,
  type Stage
} from '../local-node.ts';
import { installationLog, type NodeLabels } from '../node-labels.ts';
export interface NodeHost {
  onNodeConfirm(ask: (request: NodeConfirmation) => Promise<boolean>): void;
  manage(c: Command): Promise<NodeView | undefined>;
  listenNodes(fn: (view: NodeView) => void): void;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  return e;
}
// Packaged MAR glyphs only. User-provided names and paths always use textContent.
declare const NODE_ICONS: Record<string, string>;
function glyph(name: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('node-glyph');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = NODE_ICONS[name];
  return svg;
}
function command(label: string, icon: MarIconName, onClick: () => void, link = false) {
  return h(
    MarButton,
    { icon, onClick, link, class: link ? 'mar-text-action' : undefined },
    () => label
  );
}
function textAction(label: string, icon: MarIconName, onClick: () => void) {
  const field = el('span');
  field.className = 'node-action-field';
  render(command(label, icon, onClick, true), field);
  return field;
}
function iconButton(label: string, icon: string, press: () => void) {
  const b = el('button');
  b.type = 'button';
  b.onclick = press;
  b.className = 'mar-icon-action mar-icon-button';
  b.append(glyph(icon));
  b.setAttribute('aria-label', label);
  tooltips.update(b, label);
  return b;
}
function check(id: string, label: string, selected = false, change?: () => void, disabled = false) {
  const checked = shallowRef(selected);
  const wrapper = el('div');
  wrapper.className = 'node-check-field';
  // Each field is a separate Vue root, so supply unique label targets.
  render(
    h(() =>
      h(MarCheckbox, {
        id: 'node-' + id,
        label,
        disabled,
        modelValue: checked.value,
        'onUpdate:modelValue': (value: boolean) => {
          checked.value = value;
          change?.();
        }
      })
    ),
    wrapper
  );
  return { wrapper, checked };
}
function size(n: number) {
  return (n / 1048576).toFixed(1) + ' MB';
}
function pending(r: Instance) {
  return !['failed', 'ready', 'paused'].includes(r.stage);
}
export async function renderNodes(
  host: NodeHost,
  t: NodeLabels,
  locale: MarUiLocale,
  setTitle: (value: string) => void,
  setFooter: (render: () => VNode[]) => void
) {
  const main = document.querySelector('main')!;
  main.className = 'nodes';
  document.title = t.title;
  let owners: InstallOwners | undefined;
  let state: NodeView,
    selected = '',
    mode: 'list' | 'details' | 'install' | 'edit' | 'remove' = 'list',
    busy = false,
    expanded = false;
  const status = el('p');
  status.setAttribute('role', 'status');
  const body = el('div');
  main.replaceChildren(body, status);
  function controls(...buttons: VNode[]) {
    const bar = el('footer');
    bar.className = 'node-action-field';
    render(h(Fragment, buttons), bar);
    return bar;
  }
  function go(next: typeof mode, id = '') {
    const returnId = next === 'list' ? selected : '';
    mode = next;
    selected = id;
    expanded = false;
    status.textContent = '';
    draw();
    const target = returnId && cardFor(returnId);
    (target || body.querySelector<HTMLElement>('#node-name, h1, button:enabled'))?.focus();
  }
  function cardFor(id: string) {
    return body.querySelector<HTMLButtonElement>(`button[data-instance="${CSS.escape(id)}"]`);
  }
  const back = () => go('list');
  async function send(c: Command) {
    if (busy) return;
    busy = true;
    const waiting = el('span');
    waiting.className = 'node-wait';
    render(h(MarIcon, { name: 'loading-action' }), waiting);
    waiting.append(c.kind === 'refresh' ? t.loading : t.wait);
    status.replaceChildren(waiting);
    try {
      const result = await host.manage(c);
      if (!result) {
        status.textContent = t.issue;
        return;
      }
      status.textContent = result.readOnly ? t.readOnly : result.error ? t.issue : '';
      return result;
    } catch {
      status.textContent = t.issue;
    } finally {
      render(null, waiting);
      busy = false;
    }
  }
  async function refresh() {
    const s = await send({ kind: 'refresh' });
    if (s) {
      state = s;
      draw();
    } else if (!state && !busy) {
      const retry = textAction(t.retry, 'refresh', refresh);
      body.replaceChildren(retry);
    }
  }
  function progress(r: Instance) {
    const group = el('div');
    group.className = 'node-progress';
    const value =
      r.total && r.bytes ? Math.min(100, Math.floor((r.bytes / r.total) * 100)) : undefined;
    const label = t[r.stage] + (value === undefined ? '' : ` · ${value}%`);
    const p = el('progress');
    p.max = 100;
    if (value !== undefined) p.value = value;
    p.setAttribute('aria-label', label);
    group.append(el('span', label), p);
    if (r.bytes)
      group.append(
        el(
          'small',
          size(r.bytes) +
            (r.total ? ' / ' + size(r.total) : '') +
            (r.speed ? ' · ' + size(r.speed) + '/s' : '')
        )
      );
    return group;
  }
  function list() {
    setFooter(() => [
      h(
        MarButton,
        {
          type: 'primary',
          disabled: !state.server || !state.available,
          onClick: async () => {
            const server = state.server;
            const result = await send({ kind: 'owners' });
            if (
              result?.owners &&
              mode === 'list' &&
              server === state.server &&
              result.server === server
            ) {
              owners = result.owners;
              go('install');
            }
          }
        },
        () => t.add
      )
    ]);
    const header = el('header');
    header.append(el('p', t.scope), iconButton(t.refresh, 'refresh', refresh));

    body.append(header);
    if (!state.available) body.append(el('p', t.unsupported));
    else if (!state.server) body.append(el('p', t.login));
    if (!state.items.length) {
      const empty = el('p', t.empty);
      empty.className = 'empty-state';
      body.append(empty);
    }
    for (const r of [...state.items].sort(
      (a, b) => Number(b.server === state.server) - Number(a.server === state.server)
    )) {
      const row = el('article'),
        info = el('div');
      const name = el('button', r.name);
      name.type = 'button';
      name.onclick = () => go('details', r.id);
      name.className = 'node-name';
      name.dataset.instance = r.id;
      name.setAttribute('aria-label', r.name + ' · ' + t.more);
      info.append(
        name,
        el('small', r.server + (r.server === state.server ? ' · ' + t.current : '')),
        el(
          'small',
          [r.username, r.admin ? t.admin : '', r.auto ? t.auto : t.manual]
            .filter(Boolean)
            .join(' · ')
        )
      );
      if (pending(r)) info.append(progress(r));
      row.append(info);
      if (!pending(r)) {
        const indicator = el(
          'span',
          r.manageable
            ? r.running
              ? t.running
              : t.stopped
            : r.stage !== 'ready'
              ? t[r.stage]
              : r.issue
                ? t[r.issue]
                : r.running
                  ? t.running
                  : t.stopped
        );
        indicator.className = r.issue ? 'warning' : r.running ? 'running' : '';
        row.append(indicator);
      }
      row.append(glyph('chevron-right'));
      body.append(row);
    }
  }
  function settings(row?: Instance) {
    const instanceId = row?.id;
    const server = state.server;
    const form = el('form');
    form.className = 'mar-ui-form';
    const name = shallowRef(state.machine);
    const owner = shallowRef<string | number>('PERSONAL');
    const directory = owners;
    const auto = check('auto', t.auto, row?.auto ?? true, validate),
      admin = check('admin', t.admin, row?.admin, validate);
    const dirs = new Set<string>(row?.roots),
      paths = el('div');
    paths.className = 'node-roots';
    form.id = 'node-settings';
    const disabled = shallowRef(true);
    function validate() {
      disabled.value =
        !dirs.size ||
        (!!row &&
          row.admin === admin.checked.value &&
          row.auto === auto.checked.value &&
          JSON.stringify(row.roots) === JSON.stringify([...dirs]));
    }
    function showPaths() {
      paths.replaceChildren();
      for (const path of dirs) {
        const line = el('div');
        line.append(glyph('folder'), el('span', path));
        const remove = iconButton(t.removeFolder + ' ' + path, 'close', () => {
          dirs.delete(path);
          showPaths();
        });
        line.append(remove);
        paths.append(line);
      }
      validate();
    }
    const pick = textAction(t.pick, 'plus', async () => {
      const value = await send({ kind: 'pick' });
      if (value?.directory) {
        dirs.add(value.directory);
        showPaths();
      }
    });
    showPaths();
    if (row) form.append(el('p', [row.name, row.server, row.username].join(' · ')));
    else {
      const label = el('label', t.name);
      label.htmlFor = 'node-name';
      const field = el('div');
      field.className = 'node-name-field';
      if (!directory) return;
      const { organizations, username, unavailable } = directory;
      form.append(
        el(
          'p',
          [server, username, organizations.length ? '' : t.personal].filter(Boolean).join(' · ')
        )
      );
      if (unavailable) form.append(el('p', t.directoryError));
      if (organizations.length) {
        const ownerLabel = el('label', t.owner);
        ownerLabel.htmlFor = 'node-owner';
        const picker = el('div');
        picker.className = 'node-owner-field';
        const options = [{ value: 'PERSONAL', label: t.personal }, ...organizations];
        render(
          h({
            setup() {
              provide(marUiLocaleKey, shallowRef(locale));
              return () =>
                h(MarCascader, {
                  id: 'node-owner',
                  placeholder: t.owner,
                  filterable: true,
                  props: { checkStrictly: true, emitPath: false },
                  options,
                  modelValue: owner.value,
                  'onUpdate:modelValue': (value: string | number | undefined) => {
                    if (value !== undefined) owner.value = value;
                  }
                });
            }
          }),
          picker
        );
        form.append(ownerLabel, picker);
      }
      form.append(label, field);
      render(
        h(() =>
          h(MarInput, {
            id: 'node-name',
            required: true,
            maxlength: 128,
            modelValue: name.value,
            'onUpdate:modelValue': (value: string) => {
              name.value = value;
            }
          })
        ),
        field
      );
    }
    form.append(el('h2', t.roots), paths, pick, auto.wrapper, admin.wrapper);
    if (row) form.append(el('p', t.restartHint));
    setFooter(() => [
      h(MarButton, { onClick: instanceId ? () => go('details', instanceId) : back }, () => t.back),
      h(
        MarButton,
        { type: 'primary', nativeType: 'submit', form: form.id, disabled: disabled.value },
        () => (row ? t.save : t.install)
      )
    ]);
    body.append(form);
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (busy || disabled.value) return;
      if (row) {
        const result = await send({
          kind: 'settings',
          id: row.id,
          settings: {
            ...(JSON.stringify(row.roots) !== JSON.stringify([...dirs])
              ? { roots: [...dirs] }
              : {}),
            ...(row.admin !== admin.checked.value ? { admin: admin.checked.value } : {}),
            ...(row.auto !== auto.checked.value ? { auto: auto.checked.value } : {})
          }
        });
        if (!form.isConnected) return;
        if (!result || result.error) {
          // A task change can succeed even if its restart fails. Keep the draft,
          // but compare the next save against the manager's latest readback.
          const current = result?.items.find((item) => item.id === instanceId);
          if (result && current) {
            state = result;
            row = current;
            validate();
          }
          status.textContent = t.editFailed;
          return;
        }
        if (result?.saved) {
          state = result;
          go('details', row.id);
          status.textContent = t.saved;
        }
        return;
      }
      if (!directory) return;
      const result = await send({
        kind: 'install',
        userId: directory.userId,
        selection: {
          ...(typeof owner.value === 'number' ? { ownerOrganizationId: owner.value } : {}),
          name: name.value.trim(),
          roots: [...dirs],
          server,
          admin: admin.checked.value,
          auto: auto.checked.value
        }
      });
      if (result && !result.error) {
        state = result;
        if (result.created) go('details', result.created);
      }
    };
  }
  function details(r: Instance) {
    const id = r.id;
    async function act(action: Action, erase = false, remote = false) {
      const result = await send({ kind: 'action', id, action, erase, remote });
      if (result && !result.cancelled) {
        if (result.error && remote && !result.items.some((item) => item.id === id))
          status.textContent = t.remoteFailed;
        else if (action === 'cancel' && !result.error) status.textContent = t.pending;
        state = result;
        if (!result.items.some((x) => x.id === id)) {
          mode = 'list';
          selected = '';
        }
        draw();
      }
    }
    if (mode !== 'remove') body.append(el('h1', r.name));
    body.append(
      el('p', [mode === 'remove' ? r.name : '', r.server, r.username].filter(Boolean).join(' · '))
    );
    if (mode === 'remove') {
      const erase = check('erase', t.erase),
        remote = check(
          'remote',
          t.remote,
          false,
          undefined,
          state.server !== r.server || !r.nodeId
        );
      body.append(el('p', t.removeHint), erase.wrapper, remote.wrapper, el('p', t.offline));
      setFooter(() => [
        h(MarButton, { onClick: () => go('details', id) }, () => t.back),
        h(
          MarButton,
          {
            type: 'danger',
            onClick: () => act('remove', erase.checked.value, remote.checked.value)
          },
          () => t.remove
        )
      ]);
      return;
    }
    const heading = body.querySelector('h1')!;
    heading.prepend(iconButton(t.back, 'back', back));
    const actions: VNode[] = [];
    if (pending(r)) {
      body.append(progress(r));
      const steps: Stage[] = ['check', 'runtime', 'package', 'register', 'connect'];
      const current = steps.indexOf(
        r.stage === 'verify'
          ? 'runtime'
          : r.stage === 'permission'
            ? 'package'
            : r.stage === 'launchPermission'
              ? 'register'
              : r.stage
      );
      const list = el('ol');
      steps.forEach((stage, i) => {
        const item = el('li', t[stage]);
        if (i < current) item.prepend(glyph('check'));
        if (i === current) item.setAttribute('aria-current', 'step');
        list.append(item);
      });
      body.append(list);
      if (r.canCancel && ['queued', 'check', 'runtime', 'verify', 'package'].includes(r.stage))
        actions.push(h(MarButton, { onClick: () => act('cancel') }, () => t.cancel));
      actions.push(
        h(
          MarButton,
          { type: 'primary', onClick: () => send({ kind: 'background' }) },
          () => t.background
        )
      );
    } else {
      body.append(
        el(
          'h2',
          r.manageable
            ? r.running
              ? t.running
              : t.stopped
            : r.stage === 'ready'
              ? t.ready
              : t[r.stage]
        ),
        el(
          'p',
          ['v' + r.version, r.admin ? t.admin : '', r.auto ? t.auto : t.manual]
            .filter(Boolean)
            .join(' · ')
        ),
        el('p', r.roots.join(' · '))
      );
      if (r.issue || r.stage === 'failed') {
        const last = r.history.at(-1);
        // Live manageability can change after the failure. Keep both facts visible.
        const diagnosis =
          r.stage === 'failed' && last?.includes(' failed ') ? installationLog(last, t, true) : '';
        const current =
          r.issue && (!diagnosis || ['repairUnavailable', 'missing', 'unknown'].includes(r.issue))
            ? t[r.issue]
            : '';
        const summary = [current, diagnosis || t.issue].filter(Boolean).join(' · ');
        body.append(el('p', summary));
      }
      if (r.manageable) {
        body.append(
          controls(
            command(r.running ? t.stop : t.start, r.running ? 'stop' : 'play', () =>
              act(r.running ? 'stop' : 'start')
            ),
            ...(r.running ? [command(t.restart, 'refresh', () => act('restart'))] : []),
            command(t.logs, 'document', () => act('logs'), true),
            command(t.data, 'folder', () => act('data'), true)
          )
        );
      } else if (r.running) {
        body.append(
          controls(
            h('span', t.running),
            command(t.stop, 'stop', () => act('stop'))
          )
        );
      }
      if (state.server === r.server && canRetry(r))
        actions.push(h(MarButton, { type: 'primary', onClick: () => act('retry') }, () => t.retry));
      if (state.server === r.server)
        actions.push(h(MarButton, { onClick: () => act('repair') }, () => t.repair));
      if (r.nodeId) actions.push(h(MarButton, { onClick: () => go('edit', id) }, () => t.edit));
      actions.unshift(
        h(
          MarButton,
          { type: 'danger', plain: true, class: 'remove-node', onClick: () => go('remove', id) },
          () => t.remove
        )
      );
    }
    const log = el('details');
    log.open = expanded;
    log.ontoggle = () => {
      if (log.isConnected) expanded = log.open;
    };
    log.append(el('summary', t.details));
    for (const entry of r.history) {
      log.append(el('small', installationLog(entry, t, true)));
    }
    log.append(textAction(t.copy, 'copy', () => send({ kind: 'copy', id })));
    body.append(log);
    setFooter(() => actions);
  }
  function draw() {
    const focusedId =
      document.activeElement instanceof HTMLButtonElement
        ? document.activeElement.dataset.instance
        : undefined;
    const focus = body.contains(document.activeElement)
      ? (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)
      : null;
    for (const field of body.querySelectorAll(
      '.node-name-field, .node-owner-field, .node-check-field, .node-action-field'
    ))
      render(null, field);
    if (mode !== 'install') owners = undefined;
    body.replaceChildren();
    const item = state.items.find((x) => x.id === selected);
    if (mode === 'install') settings();
    else if (mode === 'edit' && item) settings(item);
    else if (item) details(item);
    else {
      mode = 'list';
      list();
    }
    setTitle(
      mode === 'install'
        ? t.add
        : mode === 'edit'
          ? t.edit
          : mode === 'remove'
            ? t.removeTitle
            : t.title
    );
    const title = body.querySelector('h1');
    if (title) title.tabIndex = -1;
    if (focusedId) cardFor(focusedId)?.focus({ preventScroll: true });
    else if (focus)
      Array.from(body.querySelectorAll('button'))
        .find((b) => (b.getAttribute('aria-label') ?? b.textContent) === focus)
        ?.focus({ preventScroll: true });
  }
  host.listenNodes((next) => {
    if (!state) return;
    if (next.server !== state.server) {
      mode = 'list';
      selected = '';
    }
    const previous = state.items.find((r) => r.id === selected);
    const current = next.items.find((r) => r.id === selected);
    const connected =
      !!current?.connectionConfirmedAt &&
      current.connectionConfirmedAt !== previous?.connectionConfirmedAt;
    state = next;
    if (connected) status.textContent = t.connected;
    if (mode === 'list' || mode === 'details') draw();
  });
  await refresh();
}
