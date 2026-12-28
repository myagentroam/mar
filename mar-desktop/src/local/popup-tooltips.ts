import { tooltips } from './tooltips.ts';

// The isolated preload rebuilds the controls every time this surface opens.
const menu = document.querySelector('[role=menu]')!;
menu.addEventListener('mar-menu-ready', () => {
  for (const button of menu.querySelectorAll<HTMLElement>('[data-hint]'))
    tooltips.update(button, button.dataset.hint!);
});
menu.addEventListener('mar-menu-hide', () => tooltips.close());
