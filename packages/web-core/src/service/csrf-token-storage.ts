/** The tab cache is optional; only the server can confirm or reject authentication. */
export const USER_CSRF_STORAGE_KEY = 'mar.user.csrf-token';

export function readCsrfToken(): string {
  try {
    return window.sessionStorage.getItem(USER_CSRF_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function clearCsrfToken(key = USER_CSRF_STORAGE_KEY): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // A blocked cache must not prevent sign-out.
  }
}

export function cacheCsrfToken(token: string, key = USER_CSRF_STORAGE_KEY): void {
  try {
    window.sessionStorage.setItem(key, token);
  } catch {
    // A quota failure can leave a previous token readable on reload.
    clearCsrfToken(key);
  }
}
