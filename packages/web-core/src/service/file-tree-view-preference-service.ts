import { readonly, shallowRef } from 'vue';

export type FileTreeViewMode = 'tree' | 'compact';
const STORAGE_KEY = 'mar.workspace-files.view-mode';

function createFileTreeViewPreferenceService() {
  const mode = shallowRef<FileTreeViewMode>('tree');
  try {
    if (localStorage.getItem(STORAGE_KEY) === 'compact') mode.value = 'compact';
  } catch {
    // Browser storage is optional; the panel must still be usable.
  }

  return {
    mode: readonly(mode),
    setMode(value: FileTreeViewMode) {
      mode.value = value;
      try {
        localStorage.setItem(STORAGE_KEY, value);
      } catch {
        // Keep the in-page preference when storage is blocked.
      }
    }
  };
}

let shared: ReturnType<typeof createFileTreeViewPreferenceService> | undefined;

export function fileTreeViewPreferenceService() {
  return (shared ??= createFileTreeViewPreferenceService());
}
