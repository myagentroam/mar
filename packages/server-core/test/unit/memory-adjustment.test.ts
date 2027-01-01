import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { hashOpaque } from '../../src/session-token.js';
import { SESSION_COOKIE_NAME } from '../../src/auth.js';
import { MemoryDreaming } from '../../src/memory/memory-dreaming.js';
import { MemoryService, registerMemoryRoutes } from '../../src/memory/memory-service.js';
import { MemoryError } from '../../src/memory/memory-error.js';

function fixture() {
  const app = Fastify();
  const service = registerMemoryRoutes({
    app,
    database: {
      raw: {} as never,
      findCurrentUserSession: () => ({
        userId: 1,
        username: 'user',
        sessionHash: 'test',
        csrfTokenHash: hashOpaque('csrf'),
        isAdmin: false,
        mustChangePassword: false
      })
    },
    key: Buffer.alloc(32, 7),
    models: {} as never,
    canManage: async () => {}
  });
  const headers = {
    cookie: `${SESSION_COOKIE_NAME}=test`,
    'x-csrf-token': 'csrf',
    accept: 'application/x-ndjson',
    'content-type': 'application/json'
  };
  const payload = { revision: 0, request: 'update' };
  return { app, service, headers, payload };
}
it.each(['/api/memory', '/api/conversation-projects/pine/memory'])(
  'streams only phases and the committed snapshot for %s',
  async (url) => {
    const { app, service, headers, payload } = fixture();
    const snapshot = { personalEnabled: true, revision: 1, summary: 'saved' };
    const revise = vi
      .spyOn(service, 'revise')
      .mockImplementationOnce(async (_u, _r, _text, _project, execution) => {
        execution!.progress('reviewing');
        execution!.progress('saving');
        return snapshot;
      })
      .mockRejectedValueOnce(new MemoryError('MEMORY_TIMEOUT'))
      .mockResolvedValueOnce(snapshot);
    try {
      const post = { method: 'POST' as const, url, headers, payload };
      const response = await app.inject(post);
      expect(
        response.body
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      ).toEqual([
        { phase: 'reviewing' },
        { phase: 'saving' },
        { result: { ...snapshot, systemEnabled: true } }
      ]);
      expect(revise.mock.calls[0]![3]).toBe(url === '/api/memory' ? undefined : 'pine');
      expect((await app.inject(post)).json().error.code).toBe('MEMORY_TIMEOUT');
      expect(
        (await app.inject({ ...post, headers: { ...headers, accept: 'application/json' } })).json()
      ).toEqual({ ...snapshot, systemEnabled: true });
    } finally {
      await app.close();
    }
  }
);
it('aborts the in-flight model when the browser closes the progress stream', async () => {
  const { app, service, headers, payload } = fixture();
  const disconnected = Promise.withResolvers<void>();
  vi.spyOn(service, 'revise').mockImplementationOnce(async (_u, _r, _text, _project, execution) => {
    execution!.progress('analyzing');
    execution!.signal.addEventListener('abort', () => disconnected.resolve(), { once: true });
    await disconnected.promise;
    throw new Error('cancelled');
  });
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const stop = new AbortController();
    const res = await fetch(origin + '/api/memory', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: stop.signal
    });
    expect((await res.body!.getReader().read()).done).toBe(false);
    stop.abort();
    await disconnected.promise;
  } finally {
    await app.close();
  }
});

const action = (name: string, args: unknown = {}) => ({ toolCalls: [{ name, arguments: args }] });
const finish = action('finish_memory');
it('uses scoped stable item IDs for atomic multi-topic edits and remembers rejected targets', async () => {
  const current = '# About me\n- Developer\n\n# Working style\n- Old\n- Keep';
  const first = { section: 'identity', replace: [1], items: ['Designer'] };
  const other = { section: 'workflow', replace: [2], items: ['New'] };
  const generate = vi
    .fn()
    .mockResolvedValueOnce(action('edit_items', { edits: [first, { ...other, replace: [1] }] }))
    .mockResolvedValueOnce(action('edit_items', { edits: [first, other] }))
    .mockResolvedValueOnce(action('edit_items', { edits: [other] }))
    .mockResolvedValueOnce(finish)
    .mockRejectedValue(new Error('unexpected turn'));
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    'update both',
    'high'
  );
  expect(result).toBe('# About me\n- Designer\n\n# Working style\n- New\n- Keep');
  const views = generate.mock.calls.map((c) => JSON.parse(c[2].messages[0].content));
  expect(views[0].now).toMatch(/^\d{4}-/);
  expect(views[0].draft).toContain('[2] Old');
  expect(views[1].draft).toEqual(views[0].draft);
  expect(views[2].draft).toContain('[3] Keep');
  expect(views[3].draft).toEqual(views[2].draft);
  expect(generate.mock.calls[3]![2].system).toContain('MEMORY_ITEM_TARGET');
});

it('cancels just the disconnected manual edit and reports progress without publishing a draft', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'm',
    reasoningEffort: 'high'
  });
  const before = { personalEnabled: true, summary: '', revision: 0 };
  vi.spyOn(memory.store, 'read').mockResolvedValue(before);
  const commit = vi.spyOn(memory.store, 'commit').mockResolvedValue(before);
  const controller = new AbortController();
  const progress = vi.fn();
  vi.spyOn(memory.dream, 'revise')
    .mockImplementationOnce(async (_u, _m, signal) => {
      controller.abort();
      signal.throwIfAborted();
      return 'bad';
    })
    .mockResolvedValueOnce(null);
  await expect(
    memory.revise(1, 0, 'change', undefined, { signal: controller.signal, progress })
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(commit).not.toHaveBeenCalled();
  await memory.revise(1, 0, 'check', undefined, { signal: new AbortController().signal, progress });
  expect(commit).toHaveBeenCalledOnce();
  expect(progress).toHaveBeenCalledWith('saving');
});

it('classifies a service deadline separately from a configuration error and never saves', async () => {
  const { app, service } = fixture();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  try {
    vi.spyOn(service, 'configuration').mockResolvedValue({
      enabled: true,
      modelId: 'm',
      reasoningEffort: 'high'
    });
    vi.spyOn(service.store, 'read').mockResolvedValue({
      personalEnabled: true,
      summary: '',
      revision: 0
    });
    const commit = vi.spyOn(service.store, 'commit');
    vi.spyOn(service.dream, 'revise').mockImplementationOnce(async () => {
      deadline.abort(new DOMException('deadline', 'TimeoutError'));
      return 'late';
    });
    await expect(service.revise(1, 0, 'adjust')).rejects.toMatchObject({ code: 'MEMORY_TIMEOUT' });
    expect(commit).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
    await app.close();
  }
});

it('rejects a batch containing a copied text target and preserves all original entries', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('edit_items', {
        edits: [
          { section: 'identity', replace: [1], items: [] },
          { section: 'workflow', replace: ['Keep'], items: [] }
        ]
      })
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '# About me\n- Developer\n\n# Working style\n- Keep',
    'update both',
    'high'
  );
  expect(result).toBeNull();
  expect(generate.mock.calls[1]![2].system).toContain('MEMORY_ITEM_TARGET');
});
it('does not claim rollback if the connection fails during commit at the deadline', async () => {
  const { app, service } = fixture();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  try {
    vi.spyOn(service, 'configuration').mockResolvedValue({
      enabled: true,
      modelId: 'm',
      reasoningEffort: 'high'
    });
    vi.spyOn(service.store, 'read').mockResolvedValue({
      personalEnabled: true,
      summary: '',
      revision: 0
    });
    vi.spyOn(service.dream, 'revise').mockResolvedValue('saved');
    const lost = new Error('commit response lost');
    vi.spyOn(service.store, 'commit').mockImplementationOnce(async () => {
      deadline.abort(new DOMException('deadline', 'TimeoutError'));
      throw lost;
    });
    await expect(service.revise(1, 0, 'adjust')).rejects.toMatchObject({
      code: 'MEMORY_RESULT_UNKNOWN'
    });
  } finally {
    timeout.mockRestore();
    await app.close();
  }
});

it('locates a rejected edit and keeps feedback changing after four failures without disclosing rejected text', async () => {
  const wrong = action('edit_items', {
    edits: [
      { section: 'identity', replace: [], items: ['private rejected fact'] },
      { section: 'workflow', replace: [1], items: [] }
    ]
  });
  const generate = vi.fn();
  for (let i = 0; i < 6; i++) generate.mockResolvedValueOnce(wrong);
  generate
    .mockResolvedValueOnce(
      action('edit_items', { edits: [{ section: 'identity', replace: [1], items: ['Designer'] }] })
    )
    .mockResolvedValueOnce(finish)
    .mockRejectedValue(new Error('unexpected turn'));
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '# About me\n- Developer',
    'update my role',
    'high'
  );
  expect(result).toBe('# About me\n- Designer');
  const inputs = generate.mock.calls.map((c) => c[2]);
  expect(inputs[6].system).toContain('edit 2 of 2');
  expect(inputs[6].system).toContain('6 consecutive rejections');
  expect(inputs[6].system).not.toBe(inputs[5].system);
  expect(inputs[7].system).not.toContain('consecutive rejections');
  expect(JSON.stringify(inputs)).not.toContain('private rejected fact');
});

it('flags repeated unchanged previews without forcing completion or suggesting unavailable cue tools', async () => {
  const same = action('edit_items', {
    edits: [{ section: 'progress', replace: [], items: ['Waiting'] }]
  });
  const generate = vi
    .fn()
    .mockResolvedValueOnce(same)
    .mockResolvedValueOnce(same)
    .mockResolvedValueOnce(same)
    .mockResolvedValueOnce(finish)
    .mockRejectedValue(new Error('unexpected turn'));
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'Track the blocker',
    'high',
    { id: 'p', name: 'Test' }
  );
  expect(result).toBe('# Current progress\n- Waiting');
  const inputs = generate.mock.calls.map((c) => c[2]);
  expect(inputs[1].system).not.toContain('unchanged preview');
  expect(inputs[2].system).toContain('unchanged preview');
  expect(inputs[3].system).not.toBe(inputs[2].system);
  expect(inputs[1].messages[0].content).not.toContain('Retire invalidated candidates');
});

it('distinguishes wrong, missing, duplicate and stale IDs across no-ops without leaking arguments', async () => {
  const edit = (section: string, replace: number[], items: string[] = []) =>
    action('edit_items', { edits: [{ section, replace, items }] });
  const same = edit('identity', [], ['Developer']);
  const actions = [
    edit('workflow', [1], ['private replacement']),
    same,
    edit('identity', [99]),
    same,
    edit('identity', [1, 1]),
    edit('identity', [1], ['Designer']),
    edit('identity', [1]),
    finish
  ];
  const generate = vi.fn(async () => actions.shift()!);
  const inputs: string[] = [];
  const result = await new MemoryDreaming({
    generate: async (...args) => {
      inputs.push(args[2].system);
      return { text: '', ...(await generate()) };
    }
  }).revise(1, 'm', AbortSignal.timeout(2000), '# About me\n- Developer', 'update', 'high');
  expect(result).toBe('# About me\n- Designer');
  expect(inputs[1]).toContain('wrong_section');
  expect(inputs[1]).toContain('"owner":"identity"');
  expect(inputs[3]).toContain('"target":99');
  expect(inputs[3]).toContain('not_found');
  expect(inputs[4]).toContain('4 actions without progress');
  expect(inputs[5]).toContain('duplicate');
  expect(inputs[6]).not.toContain('without progress');
  expect(inputs[7]).toContain('stale');
  expect(inputs.join('')).not.toContain('private replacement');
});

it('does not mistake cached ranking changes for new evidence', async () => {
  const search = vi.fn(async () => []);
  const generate = vi.fn();
  for (const term of ['one', 'two', 'one', 'two', 'three'])
    generate.mockResolvedValueOnce(action('search_memory', { keywords: [term] }));
  generate.mockResolvedValueOnce(finish).mockRejectedValue(Error('unexpected turn'));
  await new MemoryDreaming({ generate }, undefined, undefined, search).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'verify',
    'high'
  );
  expect(search).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls[4]![2].system).toContain('2 actions without progress');
  expect(generate.mock.calls[5]![2].system).not.toContain('without progress');
});
