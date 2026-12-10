import { randomBytes } from 'node:crypto';
import { MarctlError } from './errors.mjs';

/** Consume paced Node batches without exposing a resumable search or retaining an abandoned scan. */
export async function searchSessionHistory({ args, client, env, translate, signal }) {
  const sessionId = args.all ? undefined : (args.sessionId ?? env.MAR_CTL_SESSION_ID);
  if (!args.all && !sessionId)
    throw new MarctlError(translate('errors.sessionSearchScopeRequired'), {
      code: 'MARCTL_SESSION_CONTEXT_REQUIRED'
    });
  const body = {
    action: 'search',
    query: args.query,
    ...(sessionId === undefined ? {} : { sessionId })
  };
  const id = randomBytes(16).toString('hex');
  const limit = args.limit ?? 20;
  const deadline = AbortSignal.timeout(65_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const matches = [];
  let offset;
  let done = false;
  let partial = false;
  let truncated = false;
  try {
    do {
      requestSignal.throwIfAborted();
      const result = await client.sessionCommand(
        {
          ...body,
          scan: { id, ...(offset === undefined ? {} : { offset }) }
        },
        { timeoutMs: 35_000, signal: requestSignal }
      );
      const scan = result.scan;
      if (
        !Array.isArray(result.matches) ||
        typeof result.partial !== 'boolean' ||
        typeof scan?.done !== 'boolean' ||
        scan.offset !== (offset ?? 0) + result.matches.length
      )
        throw new MarctlError(translate('errors.serverInvalidJson'), {
          code: 'MARCTL_RESPONSE_INVALID'
        });
      const remaining = limit - matches.length;
      matches.push(...result.matches.slice(0, remaining));
      offset = scan.offset;
      done = scan.done;
      partial ||= result.partial;
      truncated ||= scan.truncated === true || result.matches.length > remaining;
    } while (!done && matches.length < limit);
  } catch (error) {
    if (!deadline.aborted) throw error;
  } finally {
    if (!done) {
      // Use an independent deadline: the interrupted request signal cannot carry the cancellation.
      await client
        .sessionCommand({ ...body, scan: { id, cancel: true } }, { timeoutMs: 2000 })
        .catch(() => {});
    }
    // The command still owns signals while cleanup is pending. An interrupt at that point
    // must not publish a success result, but it must not abort the cleanup request either.
    if (signal?.aborted)
      throw new MarctlError(translate('errors.sessionSearchCancelled'), {
        code: 'MARCTL_SEARCH_CANCELLED'
      });
  }
  return {
    matches,
    partial: partial || !done,
    truncated: truncated || (!done && matches.length === limit)
  };
}
