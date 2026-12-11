import type { WorkbenchHttpService } from './workbench-http-service.js';

type Request = WorkbenchHttpService['request'];
const endpoint = '/api/auth/preferences/intelligent-ui';

// The Appearance panel can remount during a save. Track only the in-flight write
// for its HTTP owner so the new panel reads the committed value, not a cache.
const pendingWrites = new WeakMap<Request, Promise<void>>();

export async function readIntelligentUiPreference(request: Request, signal: AbortSignal) {
  const pending = pendingWrites.get(request);
  if (pending !== undefined) await pending.catch(() => undefined);
  signal.throwIfAborted();
  const { enabled } = await request<{ enabled: boolean }>(endpoint, { signal });
  return enabled;
}

export async function saveIntelligentUiPreference(request: Request, enabled: boolean) {
  const pending = request<void>(endpoint, { method: 'PUT', body: JSON.stringify({ enabled }) });
  pendingWrites.set(request, pending);
  try {
    await pending;
  } finally {
    if (pendingWrites.get(request) === pending) pendingWrites.delete(request);
  }
}
