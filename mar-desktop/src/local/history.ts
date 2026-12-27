import type { Messages } from '../messages.ts';
declare const CHEVRON_ICON: string;
declare const CLOSE_ICON: string;
/** History belongs only to the local connection form. Selection uses the normal submit guard. */
export function serverHistory(
  input: HTMLInputElement,
  addresses: string[],
  t: Messages,
  forget: (address: string) => Promise<string[]>,
  resize: (rows: number) => void
) {
  const trigger = document.createElement('button'),
    panel = document.createElement('div');
  trigger.type = 'button';
  trigger.className = 'history-toggle';
  trigger.setAttribute('aria-label', t.recent);
  trigger.setAttribute('aria-controls', 'recent');
  trigger.setAttribute('aria-expanded', 'false');
  panel.id = 'recent';
  panel.className = 'mar-compact-overlay';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', t.recent);
  const field = document.createElement('div');
  field.className = 'address-field';
  input.before(field);
  field.append(input, trigger, panel);
  field.style.setProperty('--chevron', 'url("' + CHEVRON_ICON + '")');
  field.style.setProperty('--remove', 'url("' + CLOSE_ICON + '")');
  function toggle(open: boolean) {
    if (open !== panel.hidden) return;
    trigger.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    resize(open ? Math.min(5, addresses.length) : 0);
  }
  function render() {
    field.style.setProperty('--history-height', Math.min(addresses.length, 5) * 32 + 12 + 'px');
    panel.replaceChildren();
    trigger.hidden = !addresses.length;
    for (const [i, address] of addresses.entries()) {
      const row = document.createElement('div'),
        select = document.createElement('button'),
        remove = document.createElement('button');
      select.type = remove.type = 'button';
      select.textContent = select.title = address;
      remove.className = 'remove';
      remove.setAttribute('aria-label', t.removeRecent + ' ' + address);
      remove.title = t.removeRecent;
      select.onclick = () => {
        toggle(false);
        input.value = address;
        input.dispatchEvent(new Event('input'));
        input.form!.requestSubmit();
      };
      remove.onclick = async () => {
        addresses = await forget(address);
        render();
        if (!addresses.length) {
          toggle(false);
          input.focus();
          return;
        }
        if (!panel.hidden) {
          resize(Math.min(5, addresses.length));
          panel.children[Math.min(i, addresses.length - 1)]?.querySelector('button')?.focus();
        }
      };
      row.append(select, remove);
      panel.append(row);
    }
  }
  render();
  trigger.onclick = () => toggle(panel.hidden);
  field.addEventListener('keydown', (e) => {
    if (e.isComposing || !addresses.length) return;
    if (e.key === 'Escape' && !panel.hidden) {
      e.preventDefault();
      e.stopPropagation();
      toggle(false);
      input.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    toggle(true);
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('button:first-child'));
    const index = buttons.findIndex((b) => b.parentElement?.contains(document.activeElement));
    buttons[
      e.key === 'ArrowDown'
        ? (index + 1) % buttons.length
        : index <= 0
          ? buttons.length - 1
          : index - 1
    ]?.focus();
  });
  input.addEventListener('input', () => toggle(false));
  // Do not move the footer between pointerdown and click.
  document.addEventListener('click', (e) => {
    if (!field.contains(e.target as Node)) toggle(false);
  });
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Tab' && !field.contains(document.activeElement)) toggle(false);
  });
  window.addEventListener('blur', () => toggle(false));
}
