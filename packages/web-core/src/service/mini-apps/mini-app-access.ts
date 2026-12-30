import { errorCode, isAccessDenied } from '../../util/api-error.js';

// Resource endpoints hide missing use, management and sharing grants as APP_NOT_FOUND.
export function isMiniAppUnavailable(error: unknown): boolean {
  return isAccessDenied(error) || errorCode(error) === 'APP_NOT_FOUND';
}
