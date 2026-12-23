const properties = {
  bg: 'bg-page',
  surface: 'bg-panel',
  'fill-selection': 'fill-selection',
  'fill-row-hover': 'fill-row-hover',
  text: 'text-primary',
  muted: 'text-secondary',
  border: 'border-default',
  accent: 'color-accent',
  'on-accent': 'bg-panel',
  danger: 'color-danger-text',
  focus: 'color-accent',
  radius: 'radius-surface',
  font: 'font-sans'
};
/** Export the resolved palette, not console stylesheets or account preferences. */
export function miniAppTheme() {
  const root = document.documentElement,
    css = getComputedStyle(root);
  const theme = root.dataset.theme === 'dark' ? 'dark' : 'light';
  return {
    theme,
    locale: root.lang || navigator.language,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, token]) => [
        '--mar-' + name,
        css.getPropertyValue('--mar-' + token).trim()
      ])
    )
  };
}
