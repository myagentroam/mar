import type { NodeStatusPage, StatusDetail, StatusKey, StatusSummary } from '@myagentroam/protocol';

export type SystemStatusRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

/** Typed, read-only HTTP boundary for system status; access remains server-authorized. */
export function createSystemStatusService(request: SystemStatusRequest, canRead: boolean) {
  if (!canRead) return undefined;
  const init = (signal?: AbortSignal): RequestInit => (signal ? { signal } : {});
  return {
    summary(days: 7 | 30 | 90, signal?: AbortSignal): Promise<StatusSummary> {
      return request<StatusSummary>(`/api/admin/system-status?days=${days}`, init(signal));
    },
    detail(key: StatusKey, days: 7 | 30 | 90, signal?: AbortSignal): Promise<StatusDetail> {
      return request<StatusDetail>(
        `/api/admin/system-status/detail?days=${days}&key=${encodeURIComponent(key)}`,
        init(signal)
      );
    },
    nodes(page: number, days: 7 | 30 | 90, signal?: AbortSignal): Promise<NodeStatusPage> {
      return request<NodeStatusPage>(
        `/api/admin/system-status/nodes?days=${days}&page=${page}`,
        init(signal)
      );
    }
  };
}

export type SystemStatusService = NonNullable<ReturnType<typeof createSystemStatusService>>;
