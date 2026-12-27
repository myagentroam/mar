// Desktop owns this optional enhancement. Match existing Web structure, never a host slot.
declare const MENU_ICONS: Record<string, string>;
const toolbar = '.resource-management-panel > .mar-table-actions';
const empty = '.work-tree-scroll > .tree-status[role="status"]';
const targets = `${toolbar}, ${empty}`;
const labels = {
  'zh-CN': { empty: '尚无节点', install: '安装本机节点' },
  'en-US': { empty: 'No nodes', install: 'Install local node' }
};

// Copy only scoped style attributes, not page handlers, identities or loading state.
function styleLike(target: Element, source: Element | null) {
  for (const attr of source?.getAttributeNames() ?? [])
    if (attr.startsWith('data-v-')) target.setAttribute(attr, '');
}
function createButton(template: HTMLButtonElement | null) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mar-ui-button mar-ui-button--default';
  if (template) {
    styleLike(button, template);
    const icon = document.createElement('span');
    icon.className = 'mar-ui-button__icon';
    icon.setAttribute('aria-hidden', 'true');
    styleLike(icon, template.querySelector('.mar-ui-button__icon'));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [key, value] of Object.entries({
      class: 'mar-icon',
      'data-mar-icon': 'node',
      'aria-hidden': 'true',
      focusable: 'false',
      viewBox: '0 0 24 24',
      width: '1em',
      height: '1em',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.75',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    }))
      svg.setAttribute(key, value);
    svg.innerHTML = MENU_ICONS.node!;
    icon.append(svg);
    button.append(icon);
  } else {
    button.className += ' mar-text-action';
    button.style.cssText = 'font:inherit;cursor:pointer;border:0;padding:0';
  }
  const label = document.createElement('span');
  label.className = 'mar-ui-button__label';
  styleLike(label, template?.querySelector('.mar-ui-button__label') ?? null);
  button.append(label);
  return button;
}

export function installNodeAction(open: () => void) {
  const buttons = new Map<Element, HTMLButtonElement>();
  function sync(target: Element) {
    const words = document.documentElement.lang.startsWith('zh')
      ? labels['zh-CN']
      : labels['en-US'];
    const tree = target.matches(empty);
    const register = target.querySelector<HTMLButtonElement>(
      ':scope > button.mar-ui-button--primary:has([data-mar-icon="plus"])'
    );
    const template = target.querySelector<HTMLButtonElement>(
      ':scope > button.mar-ui-button--default:first-child'
    );
    let button = buttons.get(target);
    if (
      tree
        ? target.querySelector(':scope > span')?.textContent?.trim() !== words.empty
        : !register || !template
    ) {
      button?.remove();
      buttons.delete(target);
      return;
    }
    if (!button) {
      button = createButton(tree ? null : template);
      button.addEventListener('click', function (event) {
        if (event.isTrusted && !this.disabled) open();
      });
      buttons.set(target, button);
    }
    const label = button.lastElementChild!;
    if (label.textContent !== words.install) label.textContent = words.install;
    const disabled = !!register?.disabled;
    if (button.disabled !== disabled) button.disabled = disabled;
    button.classList.toggle('mar-ui-button--disabled', disabled);
    if (button.parentElement !== target || button.nextElementSibling !== register)
      target.insertBefore(button, register);
  }
  // Only inspect inserted subtrees and affected controls, not the entire chat on each update.
  const observer = new MutationObserver((records) => {
    // A reused toolbar can leave the node panel without changing its own children.
    for (const [target, button] of buttons) {
      if (!target.isConnected || !target.matches(targets)) {
        buttons.delete(target);
        button.remove();
      }
    }
    const changed = new Set<Element>();
    for (const record of records) {
      if (record.target === document.documentElement && record.attributeName === 'lang') {
        document.querySelectorAll(targets).forEach(sync);
        return;
      }
      const el = record.target instanceof Element ? record.target : record.target.parentElement;
      const parent = el?.closest(targets);
      if (parent) changed.add(parent);
      for (const added of record.addedNodes) {
        if (!(added instanceof Element)) continue;
        if (added.matches(targets)) changed.add(added);
        if (added.childElementCount)
          added.querySelectorAll(targets).forEach((target) => changed.add(target));
      }
    }
    for (const target of changed) if (target.isConnected) sync(target);
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ['lang', 'disabled', 'role', 'data-mar-icon']
  });
  document.querySelectorAll(targets).forEach(sync);
}
