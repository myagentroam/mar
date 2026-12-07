import { readonly, shallowRef } from 'vue';

const STORAGE_KEY = 'mar.workspace-git-changes.view-mode';

function createGitChangesViewPreferenceService() {
  const flat = shallowRef(false);
  try {
    flat.value = localStorage.getItem(STORAGE_KEY) === 'flat';
  } catch {
    // Storage may be unavailable; keep the preference for the current page.
  }
  return {
    flat: readonly(flat),
    toggle() {
      flat.value = !flat.value;
      try {
        localStorage.setItem(STORAGE_KEY, flat.value ? 'flat' : 'tree');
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
