import { readonly, shallowRef } from 'vue';

export type GitChangesViewMode = 'tree' | 'flat';
const STORAGE_KEY = 'mar.workspace-git-changes.view-mode';

function createGitChangesViewPreferenceService() {
  const mode = shallowRef<GitChangesViewMode>('tree');
  try {
    if (localStorage.getItem(STORAGE_KEY) === 'flat') mode.value = 'flat';
  } catch {
    // Storage may be unavailable; keep the preference for the current page.
  }
  return {
    mode: readonly(mode),
    setMode(value: GitChangesViewMode) {
      if (mode.value === value) return;
      mode.value = value;
      try {
        localStorage.setItem(STORAGE_KEY, value);
      } catch {
        // Switching the view does not depend on persistence.
      }
    }
  };
}

let preference: ReturnType<typeof createGitChangesViewPreferenceService> | undefined;

export function gitChangesViewPreferenceService() {
  return (preference ??= createGitChangesViewPreferenceService());
}
