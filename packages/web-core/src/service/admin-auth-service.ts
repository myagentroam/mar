import { absoluteSessionTime as formatSessionTime } from '../util/workbench-presentation.js';
import type { MessageFeedback } from '../model/message-feedback.js';
import type { UserSessionSummary } from '../model/workbench.js';
/** Owns confirmed authentication and request generations for one page.
 * Identity publication invokes narrow lifecycle ports; domain cleanup and storage
 * serialization belong to the composition root and its domain owners.
 */
import { computed, proxyRefs, ref, type Ref } from 'vue';
import type { AppLocale } from '../i18n/locale-config.js';
import { cacheCsrfToken, clearCsrfToken, readCsrfToken } from './csrf-token-storage.js';
import { desktopHost } from './desktop-host.js';
import { ApiError, isAccessDenied } from '../util/api-error.js';

export interface LoginCredentials {
  readonly username: string;
  readonly password: string;
  readonly remember?: boolean;
}
export interface AuthenticationPresentation {
  readonly translate: (key: string, parameters?: Record<string, string | number>) => string;
  readonly currentLocale: () => AppLocale;
  readonly setLocale: (locale: AppLocale) => void;
}

export interface AdminState {
  readonly authenticated: boolean;
  readonly userId?: number;
  readonly mustChangePassword: boolean;
  readonly username?: string;
  readonly isAdmin?: boolean;
  readonly edition?: 'COMMUNITY' | 'ENTERPRISE';
  readonly licenseState?: 'COMMUNITY' | 'ENTERPRISE_VALID' | 'ENTERPRISE_FROZEN';
  readonly role?: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
  readonly organizationId?: number | null;
  readonly managementWritable?: boolean;
  readonly locale?: AppLocale;
}

export interface AdminAuthStateOptions {
  readonly presentation: AuthenticationPresentation;
  readonly admin: Ref<AdminState>;
  readonly loaded: Ref<boolean>;
  readonly sessions: Ref<readonly UserSessionSummary[]>;
  readonly password: Ref<string>;
  readonly passwordError: Ref<string>;
  readonly csrfToken: Ref<string>;
  readonly loading: Ref<boolean>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly renewCsrfToken: () => Promise<string>;
  readonly invalidateRequests: () => void;
  readonly onAuthenticated: () => Promise<void>;
  readonly onSignedOut: () => void;
  readonly onAccountChanged?: (userId: number) => void;
  readonly notice: MessageFeedback;
  readonly errorMessage: (error: unknown) => string;
}

const MIN_PASSWORD_LENGTH = 8;
const LOGIN_ACTIVITY_INTERVAL_MS = 60_000;
const LOGIN_ACTIVITY_FAILURE_INTERVAL_MS = 10_000;

export function createAdminAuthService(options: AdminAuthStateOptions) {
  const { translate, currentLocale } = options.presentation;
  let identityGeneration = 0;
  let refreshGeneration = 0;
  let sessionRefreshGeneration = 0;
  let activityInFlight = false;
  let nextActivityAt = 0;
  const authenticationUnknown = ref(false);
  const restoring = ref(false);
  const signingOut = ref(false);
  let minimumMask: Promise<void> | undefined;
  const sessionsRefreshing = ref(false);
  const sessionsManualRefresh = ref(false);
  const sessionsReadState = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const sessionRevoking = ref<string>();

  async function syncBrowserLocale(
    serverLocale: AppLocale | undefined,
    isCurrent: () => boolean
  ): Promise<void> {
    while (serverLocale !== undefined && isCurrent()) {
      const locale = currentLocale();
      if (serverLocale === locale) return;
      try {
        await options.request('/api/auth/preferences/locale', {
          method: 'PUT',
          body: JSON.stringify({ locale })
        });
      } catch {
        if (isCurrent()) options.notice(translate('common.localeUpdateFailed'), 'error');
        return;
      }
      serverLocale = locale;
    }
  }

  function replaceIdentity(): number {
    identityGeneration += 1;
    refreshGeneration += 1;
    activityInFlight = false;
    nextActivityAt = 0;
    sessionsRefreshing.value = false;
    sessionsManualRefresh.value = false;
    sessionsReadState.value = 'idle';
    sessionRevoking.value = undefined;
    options.invalidateRequests();
    return identityGeneration;
  }

  async function recordSessionActivity(): Promise<void> {
    const admin = options.admin.value;
    if (!admin.authenticated || admin.mustChangePassword || options.loading.value) return;
    if (activityInFlight || performance.now() < nextActivityAt) return;
    const identity = identityGeneration;
    activityInFlight = true;
    try {
      await options.request('/api/auth/activity', { method: 'POST' });
      if (identity === identityGeneration)
        nextActivityAt = performance.now() + LOGIN_ACTIVITY_INTERVAL_MS;
    } catch (error) {
      if (identity !== identityGeneration) return;
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') returnToLogin();
      // An unavailable network cannot sign the user out. Try only after later input.
      else nextActivityAt = performance.now() + LOGIN_ACTIVITY_FAILURE_INTERVAL_MS;
    } finally {
      if (identity === identityGeneration) activityInFlight = false;
    }
  }

  async function restoreAuthenticatedWorkbench(generation: number): Promise<void> {
    try {
      await options.onAuthenticated();
    } catch (error) {
      if (generation !== identityGeneration) return;
      options.notice(
        translate('generated.adminAuthService.workbenchRecoveryFailed', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    }
  }

  function returnToLogin(): void {
    const reload = options.admin.value.authenticated;
    replaceIdentity();
    clearIdentity();
    if (!reload) return;
    signingOut.value = true;
    options.onSignedOut();
    if (minimumMask) void minimumMask.then(() => window.location.reload());
    else window.location.reload();
  }

  function clearIdentity(): void {
    options.admin.value = { authenticated: false, mustChangePassword: false };
    options.loaded.value = true;
    authenticationUnknown.value = false;
    restoring.value = false;
    options.loading.value = false;
    options.sessions.value = [];
    options.csrfToken.value = '';
    clearCsrfToken();
  }

  function publishIdentity(next: AdminState): void {
    if (typeof next.userId !== 'number') throw new Error('AUTHENTICATION_RESPONSE_INVALID');
    if (!options.admin.value.authenticated) options.onAccountChanged?.(next.userId);
    options.admin.value = next;
  }

  async function refresh(): Promise<void> {
    if (signingOut.value) return;
    const generation = ++refreshGeneration;
    const identity = identityGeneration;
    const isCurrent = () => generation === refreshGeneration && identity === identityGeneration;
    restoring.value = true;
    try {
      const nextAdmin = await options.request<AdminState>('/api/auth/me');
      if (!isCurrent()) return;
      if (!nextAdmin.authenticated) {
        returnToLogin();
        return;
      }
      if (typeof nextAdmin.userId !== 'number') throw new Error('AUTHENTICATION_RESPONSE_INVALID');
      if (options.admin.value.authenticated && nextAdmin.userId !== options.admin.value.userId) {
        returnToLogin();
        return;
      }
      const storedCsrfToken = readCsrfToken();
      if (storedCsrfToken.length === 0) await options.renewCsrfToken();
      if (!isCurrent()) return;
      if (storedCsrfToken.length > 0) options.csrfToken.value = storedCsrfToken;
      publishIdentity(nextAdmin);
      authenticationUnknown.value = false;
      // Authentication is a Server-local fact. Reveal the shell before Node-backed
      // restoration so a busy or offline Node cannot leave the refresh gate blank.
      options.loaded.value = true;
      if (nextAdmin.authenticated) await syncBrowserLocale(nextAdmin.locale, isCurrent);
      if (!isCurrent()) return;
      if (nextAdmin.authenticated && !nextAdmin.mustChangePassword)
        await restoreAuthenticatedWorkbench(identity);
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') returnToLogin();
      else {
        if (!options.admin.value.authenticated) {
          authenticationUnknown.value = true;
          options.loaded.value = true;
        }
        options.notice(
          translate('generated.adminAuthService.authenticationRecoveryFailed', {
            value0: options.errorMessage(error)
          }),
          'error',
          error
        );
      }
    } finally {
      if (isCurrent()) restoring.value = false;
    }
  }

  async function refreshSessions(manual = false): Promise<void> {
    const identity = identityGeneration;
    const generation = ++sessionRefreshGeneration;
    const isCurrent = () =>
      identity === identityGeneration && generation === sessionRefreshGeneration;
    if (!options.admin.value.authenticated || options.admin.value.mustChangePassword) {
      sessionsRefreshing.value = false;
      sessionsManualRefresh.value = false;
      sessionsReadState.value = 'idle';
      options.sessions.value = [];
      return;
    }
    sessionsRefreshing.value = true;
    sessionsManualRefresh.value = manual;
    if (!manual && sessionsReadState.value !== 'ready') sessionsReadState.value = 'loading';
    try {
      const result = await options.request<{ sessions: readonly UserSessionSummary[] }>(
        '/api/auth/sessions'
      );
      if (isCurrent()) {
        options.sessions.value = result.sessions;
        sessionsReadState.value = 'ready';
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (isAccessDenied(error)) {
        options.sessions.value = [];
        sessionsReadState.value = 'failed';
      } else if (sessionsReadState.value !== 'ready') sessionsReadState.value = 'failed';
      else if (manual) options.notice(translate('common.refreshFailed'), 'error', error);
    } finally {
      if (isCurrent()) {
        sessionsRefreshing.value = false;
        sessionsManualRefresh.value = false;
      }
    }
  }

  async function logoutSession(session: UserSessionSummary): Promise<void> {
    if (sessionRevoking.value !== undefined || sessionsRefreshing.value || options.loading.value)
      return;
    const generation = identityGeneration;
    if (session.current)
      return signOut(`/api/auth/sessions/${encodeURIComponent(session.id)}`, 'DELETE');
    sessionRevoking.value = session.id;
    try {
      await options.request(`/api/auth/sessions/${encodeURIComponent(session.id)}`, {
        method: 'DELETE'
      });
    } catch (error) {
      if (generation !== identityGeneration) return;
      options.notice(
        translate('generated.adminAuthService.unableToRevokeTheSignInSession', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
      return;
    } finally {
      if (generation === identityGeneration) sessionRevoking.value = undefined;
    }
    if (generation === identityGeneration) {
      options.sessions.value = options.sessions.value.filter((row) => row.id !== session.id);
      options.notice(translate('common.sessionRevoked'), 'success');
      await refreshSessions();
    }
  }

  async function login(credentials: LoginCredentials): Promise<void> {
    const generation = replaceIdentity();
    options.loading.value = true;

    try {
      const { username, password, remember } = credentials;
      const result = await options.request<AdminState & { csrfToken: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password, locale: currentLocale() })
      });
      if (generation !== identityGeneration) return;
      options.invalidateRequests();
      refreshGeneration += 1;
      if (options.admin.value.authenticated) return returnToLogin();
      if (remember && result.authenticated && !result.mustChangePassword) {
        void desktopHost()
          ?.savedLogin?.save(username, password)
          .catch(() => false)
          .then((saved) => {
            if (!saved && generation === identityGeneration)
              options.notice(translate('auth.saveFailed'), 'warning');
          });
      }
      options.csrfToken.value = result.csrfToken;
      cacheCsrfToken(result.csrfToken);
      publishIdentity(result);
      authenticationUnknown.value = false;
      await syncBrowserLocale(result.locale, () => generation === identityGeneration);
      if (generation !== identityGeneration) return;
      if (!result.mustChangePassword) await restoreAuthenticatedWorkbench(generation);
    } catch (error) {
      if (generation !== identityGeneration) return;
      options.notice(
        translate('generated.adminAuthService.signInFailed', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    } finally {
      if (generation === identityGeneration) options.loading.value = false;
    }
  }

  async function recoverPasswordChange(generation: number): Promise<void> {
    try {
      await restoreAuthenticatedWorkbench(generation);
      if (generation !== identityGeneration) return;
      await refreshSessions();
    } catch (error) {
      if (generation !== identityGeneration) return;
      options.notice(
        translate('generated.adminAuthService.unableToUpdateThePassword', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    } finally {
      if (generation === identityGeneration) options.loading.value = false;
    }
  }

  async function changePassword(
    input: {
      readonly currentPassword: string;
      readonly password: string;
      readonly confirmation: string;
    },
    onConfirmed?: () => void
  ): Promise<boolean> {
    if (input.password.length < MIN_PASSWORD_LENGTH) {
      options.passwordError.value = translate(
        'generated.adminAuthService.theNewPasswordMustContainAtLeast',
        { value0: MIN_PASSWORD_LENGTH }
      );
      return false;
    }
    if (input.password !== input.confirmation) {
      options.passwordError.value = translate(
        'generated.adminAuthService.theNewPasswordsDoNotMatch'
      );
      return false;
    }
    const generation = replaceIdentity();
    let recoveryStarted = false;
    options.passwordError.value = '';
    options.loading.value = true;

    try {
      const result = await options.request<AdminState & { csrfToken: string }>(
        '/api/auth/change-password',
        {
          method: 'POST',
          body: JSON.stringify({ currentPassword: input.currentPassword, password: input.password })
        }
      );
      if (generation !== identityGeneration) return false;
      options.invalidateRequests();
      refreshGeneration += 1;
      if (typeof result.userId !== 'number') throw new Error('AUTHENTICATION_RESPONSE_INVALID');
      if (options.admin.value.authenticated && options.admin.value.userId !== result.userId) {
        returnToLogin();
        return true;
      }
      publishIdentity(result);
      options.csrfToken.value = result.csrfToken;
      cacheCsrfToken(result.csrfToken);
      options.password.value = '';
      // Let the initiating dialog close before feedback chooses its visible owner.
      onConfirmed?.();
      options.notice(
        translate('generated.adminAuthService.passwordUpdatedPreviousSignInSessionsWere'),
        'success'
      );
      recoveryStarted = true;
      void recoverPasswordChange(generation);
      return true;
    } catch (error) {
      if (generation !== identityGeneration) return false;
      options.notice(
        translate('generated.adminAuthService.unableToUpdateThePassword', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
      return false;
    } finally {
      if (!recoveryStarted && generation === identityGeneration) options.loading.value = false;
    }
  }

  const logout = () => signOut('/api/auth/logout', 'POST');

  // Start the request with the mask, not after its minimum display interval.
  async function signOut(path: string, method: 'POST' | 'DELETE'): Promise<void> {
    if (signingOut.value) return;
    const generation = identityGeneration;
    signingOut.value = true;
    options.loading.value = true;
    try {
      minimumMask = new Promise<void>((resolve) => setTimeout(resolve, 500));
      await options.request(path, { method });
      await minimumMask;
      minimumMask = undefined;
      if (generation === identityGeneration) returnToLogin();
    } catch (error) {
      if (generation !== identityGeneration) return;
      minimumMask = undefined;
      signingOut.value = false;
      options.loading.value = false;
      options.notice(
        translate('generated.adminAuthService.unableToSignOut', {
          value0: options.errorMessage(error)
        }),
        'error',
        error
      );
    }
  }

  return {
    view: proxyRefs({
      signingOut,
      admin: options.admin,
      adminLoaded: options.loaded,
      authenticationUnknown,
      authenticationRestoring: restoring,
      adminSessions: options.sessions,
      adminSessionsRefreshing: sessionsRefreshing,
      adminSessionsManualRefresh: sessionsManualRefresh,
      adminSessionsReadState: sessionsReadState,
      adminSessionRevoking: sessionRevoking,
      changePassword,
      csrfToken: options.csrfToken,
      formatSessionTime,
      loading: options.loading,
      locked: computed(
        () => options.admin.value.authenticated && options.admin.value.mustChangePassword
      ),
      login,
      logout,
      logoutAdminSession: logoutSession,
      newPassword: options.password,
      passwordValidationError: options.passwordError,
      refreshAdmin: refresh,
      refreshAdminSessions: () => refreshSessions(true),
      renewCsrfToken: options.renewCsrfToken,
      request: options.request
    }),
    authenticationUnknown,
    restoring,
    returnToLogin,
    recordSessionActivity,
    refresh,
    refreshSessions,
    logoutSession,
    login,
    changePassword,
    logout
  };
}

export interface WorkbenchIdentityView {
  signingOut: boolean;
  admin: {
    readonly userId?: number;
    readonly authenticated: boolean;
    readonly mustChangePassword: boolean;
    readonly username?: string;
    readonly isAdmin?: boolean;
    readonly edition?: 'COMMUNITY' | 'ENTERPRISE';
    readonly licenseState?: 'COMMUNITY' | 'ENTERPRISE_VALID' | 'ENTERPRISE_FROZEN';
    readonly role?: 'ADMIN' | 'ORG_ADMIN' | 'MEMBER' | null;
    readonly organizationId?: number | null;
    readonly managementWritable?: boolean;
    readonly locale?: AppLocale;
  };
  adminLoaded: boolean;
  authenticationUnknown: boolean;
  authenticationRestoring: boolean;
  adminSessionsRefreshing: boolean;
  adminSessionsManualRefresh: boolean;
  adminSessionsReadState: 'idle' | 'loading' | 'ready' | 'failed';
  adminSessionRevoking: string | undefined;
  adminSessions: readonly {
    readonly id: string;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly ipAddress: string;
    readonly userAgent: string;
    readonly current: boolean;
  }[];
  changePassword: (
    input: {
      readonly currentPassword: string;
      readonly password: string;
      readonly confirmation: string;
    },
    onConfirmed?: () => void
  ) => Promise<boolean>;
  csrfToken: string;
  formatSessionTime: (value: number, timeZone?: string) => string;
  loading: boolean;
  locked: boolean;
  login: (credentials: LoginCredentials) => Promise<void>;
  logout: () => Promise<void>;
  logoutAdminSession: (session: UserSessionSummary) => Promise<void>;
  newPassword: string;
  passwordValidationError: string;
  refreshAdmin: () => Promise<void>;
  refreshAdminSessions: () => Promise<void>;
  renewCsrfToken: () => Promise<string>;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
}
