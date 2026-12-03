import {
  WORKBENCH_NOTES_PATH,
  scratchpadId,
  workbenchNoteLimits,
  workbenchNotesSchema,
  type WorkbenchNotes
} from '@myagentroam/protocol';
import { computed, ref, shallowReactive, shallowRef } from 'vue';
import { errorCode } from '../util/api-error.js';
import { createUuid } from '../util/uuid.js';
import { mergeWorkbenchNoteBody } from './workbench-note-merge.js';

interface Draft {
  readonly base: string;
  readonly body: string;
  readonly title: string;
  // A string is the unconfirmed body; true represents older tab-local drafts.
  readonly submitted: string | boolean;
}

type NotesRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
type DraftCache = { read(): string | null; write(value: string | null): void };

function restoreDrafts(cache?: DraftCache): Map<string, Draft> {
  try {
    const saved = cache?.read();
    if (saved) return new Map(JSON.parse(saved) as [string, Draft][]);
  } catch {
    // Storage denial or an unreadable entry does not block reading server notes.
  }
  return new Map();
}

function bodyOf(snapshot: WorkbenchNotes, id: string): string | undefined {
  return id === scratchpadId
    ? snapshot.scratchpad
    : snapshot.notes.find((note) => note.id === id)?.body;
}

/** Owns the account snapshot, drafts and serialized sync; the surface supplies tab-local storage. */
export function createWorkbenchNotesService(request: NotesRequest, cache?: DraftCache) {
  const snapshot = shallowRef<WorkbenchNotes>();
  const loading = ref(false);
  const saving = ref(false);
  const readError = shallowRef<unknown>();
  const draftError = shallowRef<unknown>();
  const actionError = shallowRef<unknown>();
  const drafts = shallowReactive(restoreDrafts(cache));
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();
  let refreshing: Promise<void> | undefined;
  let needsDraftRefresh = false;
  let composition: PromiseWithResolvers<void> | undefined;

  function startComposition(): void {
    composition ??= Promise.withResolvers<void>();
  }

  function endComposition(): void {
    composition?.resolve();
    composition = undefined;
  }

  function cacheDrafts(): void {
    try {
      cache?.write(drafts.size === 0 ? null : JSON.stringify([...drafts]));
    } catch {
      // Keep the in-memory copy and ordinary autosave if browser storage is unavailable.
    }
  }

  function serial<T>(operation: () => Promise<T>): Promise<T | undefined> {
    const result = tail.then(() => (lifetime.signal.aborted ? undefined : operation()));
    tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  async function read(): Promise<void> {
    const response = await request(WORKBENCH_NOTES_PATH, { signal: lifetime.signal });
    // A composing field still edits the visible version, even if a GET has
    // completed. Apply the snapshot after that input becomes a draft.
    if (composition) await composition.promise;
    lifetime.signal.throwIfAborted();
    const next = workbenchNotesSchema.parse(response);
    // Rebase cleanly separable edits before exposing the remote snapshot. If a
    // write might already have committed, its edits cannot safely be replayed.
    let rebased = false;
    for (const [id, draft] of drafts) {
      const remote = bodyOf(next, id);
      if (remote === undefined || remote === draft.base) continue;
      if (remote === draft.submitted) {
        drafts.set(id, { ...draft, base: remote, submitted: false });
      } else {
        if (draft.submitted !== false || remote === draft.body || draft.body === draft.base)
          continue;
        const body = mergeWorkbenchNoteBody(draft.base, draft.body, remote);
        if (body === undefined) continue;
        drafts.set(id, { ...draft, base: remote, body });
      }
      rebased = true;
    }
    if (rebased) cacheDrafts();
    snapshot.value = next;
    needsDraftRefresh = false;
    readError.value = undefined;
  }

  async function write(next: WorkbenchNotes): Promise<void> {
    const response = await request(WORKBENCH_NOTES_PATH, {
      method: 'PUT',
      body: JSON.stringify(next),
      signal: lifetime.signal
    });
    lifetime.signal.throwIfAborted();
    snapshot.value = workbenchNotesSchema.parse(response);
    needsDraftRefresh = false;
    readError.value = undefined;
  }

  async function saveDrafts(retryConflict = true): Promise<void> {
    // A lost response may hide a committed write. A close/typing flush must not
    // use the old snapshot to conclude that a revert has already been saved.
    if (needsDraftRefresh && drafts.size > 0) {
      try {
        await read();
      } catch (error) {
        if (!lifetime.signal.aborted) draftError.value = error;
        return;
      }
    }
    const current = snapshot.value;
    if (!current) return;
    const ready = new Map<string, { sent: Draft; previousSubmission: Draft['submitted'] }>();
    const count = drafts.size;
    for (const [id, draft] of drafts) {
      const remote = bodyOf(current, id);
      // A revert cancels an unsent edit. After a lost response, send a CAS even
      // if readback still shows the original body: the earlier write may arrive later.
      const reverted = draft.body === draft.base;
      if (reverted ? draft.submitted === false : remote === draft.body) {
        drafts.delete(id);
      } else if (remote === draft.base) {
        const submitted = {
          ...draft,
          // Retain the earlier changed body when this write only fences a revert.
          submitted: reverted ? draft.submitted : draft.body
        };
        drafts.set(id, submitted);
        ready.set(id, { sent: submitted, previousSubmission: draft.submitted });
      }
    }
    if (ready.size > 0 || drafts.size !== count) cacheDrafts();
    if (ready.size === 0) {
      draftError.value = undefined;
      return;
    }
    saving.value = true;
    try {
      await write({
        revision: current.revision,
        scratchpad: ready.get(scratchpadId)?.sent.body ?? current.scratchpad,
        notes: current.notes.map((note) => ({
          ...note,
          body: ready.get(note.id)?.sent.body ?? note.body
        }))
      });
      for (const [id, { sent }] of ready) {
        const latest = drafts.get(id);
        if (latest === sent) drafts.delete(id);
        // Input can continue during the request. Its next save builds on the acknowledged body.
        else if (latest) drafts.set(id, { ...latest, base: sent.body, submitted: false });
      }
      cacheDrafts();
      draftError.value = undefined;
    } catch (error) {
      if (lifetime.signal.aborted) return;
      needsDraftRefresh = true;
      if (errorCode(error) === 'WORKBENCH_NOTES_CONFLICT') {
        // A 409 rules out this write, but not an earlier write whose response was lost.
        for (const [id, { sent, previousSubmission }] of ready) {
          const draft = drafts.get(id);
          if (draft?.submitted === sent.submitted && draft.submitted !== previousSubmission)
            drafts.set(id, { ...draft, submitted: previousSubmission });
        }
        cacheDrafts();
        if (retryConflict) {
          await saveDrafts(false);
          return;
        }
      }
      draftError.value = error;
    } finally {
      saving.value = false;
    }
  }

  function refresh(): Promise<void> {
    if (refreshing) return refreshing;
    refreshing = serial(async () => {
      loading.value = true;
      try {
        await read();
        actionError.value = undefined;
        await saveDrafts();
      } catch (error) {
        if (!lifetime.signal.aborted) readError.value = error;
      } finally {
        loading.value = false;
      }
    }).finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    return serial(() => saveDrafts());
  }

  function edit(id: string, body: string): void {
    const current = snapshot.value;
    if (!current) return;
    const existing = drafts.get(id);
    const base = existing?.base ?? bodyOf(current, id);
    if (base === undefined) return;
    drafts.set(id, {
      base,
      body,
      title: existing?.title ?? current.notes.find((note) => note.id === id)?.title ?? '',
      submitted: existing?.submitted ?? false
    });
    cacheDrafts();
    clearTimeout(timer);
    timer = setTimeout(() => {
      void flush();
    }, 450);
  }

  function change<T>(
    transform: (current: WorkbenchNotes) => { next: WorkbenchNotes; result: T } | undefined
  ) {
    return serial(async () => {
      const current = snapshot.value;
      const change = current && transform(current);
      if (!change) return undefined;
      saving.value = true;
      try {
        await write(change.next);
        actionError.value = undefined;
        return change.result;
      } catch (error) {
        if (lifetime.signal.aborted) return undefined;
        actionError.value = error;
        if (errorCode(error) === 'WORKBENCH_NOTES_CONFLICT') {
          try {
            await read();
          } catch (refreshError) {
            if (!lifetime.signal.aborted) readError.value = refreshError;
          }
        }
        return undefined;
      } finally {
        saving.value = false;
      }
    });
  }

  function create(body = '', title = '') {
    return change((current) => {
      if (current.notes.length >= workbenchNoteLimits.count) return undefined;
      const id = createUuid();
      return { next: { ...current, notes: [...current.notes, { id, title, body }] }, result: id };
    });
  }

  function discardDraft(id: string): void {
    if (drafts.delete(id)) cacheDrafts();
    if (drafts.size === 0) draftError.value = undefined;
  }

  async function saveCopy(id: string) {
    const draft = drafts.get(id);
    if (!draft) return undefined;
    const created = await create(draft.body, draft.title);
    if (created && drafts.get(id) === draft) discardDraft(id);
    return created;
  }

  async function remove(id: string) {
    const removed = await change((current) => {
      const index = current.notes.findIndex((note) => note.id === id);
      if (index < 0) return undefined;
      return {
        next: { ...current, notes: current.notes.filter((note) => note.id !== id) },
        result: current.notes[index + 1]?.id ?? current.notes[index - 1]?.id ?? scratchpadId
      };
    });
    if (removed) discardDraft(id);
    return removed;
  }

  function rename(id: string, title: string) {
    return change((current) =>
      current.notes.some((note) => note.id === id)
        ? {
            next: {
              ...current,
              notes: current.notes.map((note) => (note.id === id ? { ...note, title } : note))
            },
            result: true
          }
        : undefined
    );
  }

  function move(id: string, target: string | -1 | 1) {
    return change((current) => {
      const from = current.notes.findIndex((note) => note.id === id);
      const to =
        typeof target === 'number'
          ? from + target
          : current.notes.findIndex((note) => note.id === target);
      const note = current.notes[from];
      if (!note || to < 0 || to >= current.notes.length || from === to) return undefined;
      const notes = [...current.notes];
      notes.splice(from, 1);
      notes.splice(to, 0, note);
      return { next: { ...current, notes }, result: true };
    });
  }

  return {
    snapshot: computed(() => snapshot.value),
    loading: computed(() => loading.value),
    saving: computed(() => saving.value),
    readError: computed(() => readError.value),
    draftError: computed(() => draftError.value),
    actionError: computed(() => actionError.value),
    pending: computed(() => drafts.size > 0),
    orphaned: computed(() =>
      snapshot.value ? [...drafts].filter(([id]) => bodyOf(snapshot.value!, id) === undefined) : []
    ),
    body: (id: string) =>
      drafts.get(id)?.body ?? (snapshot.value && bodyOf(snapshot.value, id)) ?? '',
    conflict(id: string) {
      const draft = drafts.get(id);
      if (!draft || !snapshot.value) return undefined;
      const remote = bodyOf(snapshot.value, id);
      return remote === draft.base || remote === draft.body ? undefined : { remote };
    },
    discardDraft,
    refresh,
    flush,
    startComposition,
    endComposition,
    edit,
    create,
    saveCopy,
    remove,
    rename,
    move,
    dispose() {
      lifetime.abort();
      endComposition();
      clearTimeout(timer);
      drafts.clear();
      cacheDrafts();
      snapshot.value = undefined;
    }
  };
}

export type WorkbenchNotesService = ReturnType<typeof createWorkbenchNotesService>;
