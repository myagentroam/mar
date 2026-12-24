import { readonly, ref } from 'vue';
export type ThemePreference = 'dark' | 'daylight';
export const THEME_STORAGE_KEY = 'mar.theme';
export const paletteRevision = ref(0);
let queued = false;
/** Publish the effective palette once after the current style changes settle. */
export function notifyPaletteChange() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    paletteRevision.value++;
    if (typeof document === 'undefined') return;
    document
      .querySelector?.('meta[name="theme-color"]')
      ?.setAttribute(
        'content',
        getComputedStyle(document.documentElement).getPropertyValue('--mar-bg-page').trim()
      );
  });
}
export function parseStoredThemePreference(value: unknown): ThemePreference {
  return value === 'daylight' ? 'daylight' : 'dark';
}
function applyThemePreference(theme: ThemePreference): void {
  const root = document.documentElement;
  if (theme === 'dark') {
    root.setAttribute('data-theme', theme);
    root.classList.add('dark');
    return;
  }
  root.removeAttribute('data-theme');
  root.classList.remove('dark');
}

export function createThemePreferenceService() {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    /* Blocked storage uses dark. */
  }
  const theme = ref(parseStoredThemePreference(stored));
  function apply() {
    applyThemePreference(theme.value);
    notifyPaletteChange();
  }
  function setTheme(value: ThemePreference) {
    const next = parseStoredThemePreference(value);
    localStorage.setItem(THEME_STORAGE_KEY, next);
    theme.value = next;
    apply();
  }
  apply();
  return { theme, baseTheme: readonly(theme), setTheme, paletteRevision };
}
export type ThemePreferenceService = ReturnType<typeof createThemePreferenceService>;
let shared: ThemePreferenceService | undefined;
export function themePreferenceService() {
  return (shared ??= createThemePreferenceService());
}
