import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import type { ModelAttemptDiagnostic, ModelEvent } from '../../src/model/contracts.js';
import { waitForModelRetry } from '../../src/model/http.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';
import {
  startResponsesWebSocketServer,
  type CloseableServer
} from './support/responses-transport-servers.js';

vi.mock('../../src/model/http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/model/http.js')>()),
  waitForModelRetry: vi.fn(async (_value: unknown, _attempt: number, signal: AbortSignal) => {
    if (signal.aborted) throw signal.reason;
  })
}));

const servers: CloseableServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(waitForModelRetry).mockClear();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve()))
          )
      )
  );
});

const message = 'The upstream response could not be processed.';
const upstreamError = { code: 'server_error', message };
const serviceUnavailableError = {
  code: 'service_unavailable_error',
  message: 'Unable to verify model access right now. Please retry.'
};
const envelopes = [
  { name: 'top-level error', event: { type: 'error', ...upstreamError } },
  { name: 'nested error', event: { type: 'error', error: upstreamError } },
  {
    name: 'failed response',
    event: { type: 'response.failed', response: { error: upstreamError } }
  },
  { name: 'untyped error envelope', event: { error: { type: 'server_error', message } } }
];

function configuration(baseUrl: string, transport: 'HTTP' | 'WEBSOCKET'): AgentModelConfiguration {
  return {
    id: 'responses',
    name: 'Responses',
    protocol: 'OPENAI_RESPONSES',
    baseUrl,
    apiKey: new SecretValue('local-test-key'),
    modelId: 'local-test',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['medium'],
    hostedWebSearch: false,
    responsesTransport: transport === 'HTTP' ? { transport, httpVersion: '1.1' } : { transport },
    responsesPreviousResponseId: true,
    enabled: true
  };
}

async function collect(events: AsyncIterable<ModelEvent>) {
  const result: ModelEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

it.each([
  { status: 400, error: serviceUnavailableError, retries: true },
  { status: 400, error: { type: serviceUnavailableError.code }, retries: true },
  {
    status: 400,
    error: { code: ' ', type: serviceUnavailableError.code },
    retries: true,
    normalizedCode: serviceUnavailableError.code
  },
  {
    status: 503,
    error: { type: serviceUnavailableError.code, code: 'server_is_overloaded' },
    retries: true
  },
  {
    status: 400,
    error: { type: serviceUnavailableError.code, code: 'invalid_request_error' },
    retries: false
  },
  { status: 403, error: serviceUnavailableError, retries: false }
])(
  'uses structured HTTP error identifiers: $status $error, retries=$retries',
  async ({ status, error, retries, normalizedCode }) => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error }, { status, headers: { 'retry-after': '2' } }))
      .mockImplementation(
        async () =>
          new Response(
            'data: {"type":"response.completed","response":{"id":"recovered","output":[]}}\n\n'
          )
      );
    const adapter = new OpenAiResponsesAdapter(configuration('http://127.0.0.1:1', 'HTTP'));
    const diagnostics: ModelAttemptDiagnostic[] = [];
    try {
      const outcome = collect(
        adapter.start(
          {
            system: 'Reply.',
            messages: [],
            tools: [],
            retryState: { attempts: 0 },
            onAttemptDiagnostic: (diagnostic) => {
              diagnostics.push(diagnostic);
            }
          },
          new AbortController().signal
        )
      );
      const code = normalizedCode ?? ('code' in error ? error.code : error.type);
      if (retries) {
        expect(await outcome).toContainEqual({ type: 'completed', reason: 'completed' });
        expect(waitForModelRetry).toHaveBeenCalledExactlyOnceWith(
          '2',
          0,
          expect.any(AbortSignal),
          2_000
        );
      } else {
        await expect(outcome).rejects.toMatchObject({
          code,
          retryable: false,
          details: { status }
        });
        expect(waitForModelRetry).not.toHaveBeenCalled();
      }
      expect(fetch).toHaveBeenCalledTimes(retries ? 2 : 1);
      expect(diagnostics.filter(({ state }) => state === 'FAILED')).toMatchObject([
        { errorCode: code, retryable: retries, willRetry: retries }
      ]);
    } finally {
      await adapter.close();
    }
  }
);

describe.each(['HTTP', 'WEBSOCKET'] as const)(
  '%s structured Responses server failures',
  (transport) => {
    it.each(
      [
        ...envelopes.map((envelope) => ({ ...envelope, error: upstreamError })),
        {
          name: 'service_unavailable_error',
          event: { type: 'response.failed', response: { error: serviceUnavailableError } },
          error: serviceUnavailableError
        },
        {
          name: 'service unavailable type with blank code',
          event: {
            type: 'error',
            error: {
              code: ' ',
              type: serviceUnavailableError.code,
              message: serviceUnavailableError.message
            }
          },
          error: serviceUnavailableError
        }
      ].flatMap((envelope) => [
        { ...envelope, exhausted: false },
        { ...envelope, exhausted: true }
      ])
    )('recovers $name within five attempts, exhausted=$exhausted', async (scenario) => {
      const { event, error, exhausted } = scenario;
      const responses = [
        ...Array(exhausted ? 5 : 1).fill([
          { type: 'response.created', response: { id: 'discarded' } },
          event
        ]),
        [
          { type: 'response.output_text.done', item_id: 'final', text: 'Recovered' },
          { type: 'response.completed', response: { id: 'success', output: [] } }
        ]
      ];
      const server = await startResponsesWebSocketServer([], { responsesByRequest: responses });
      servers.push(server.server);
      let httpRequests = 0;
      if (transport === 'HTTP')
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
          const events = responses[httpRequests++]!;
          return new Response(events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(''));
        });
      const adapter = new OpenAiResponsesAdapter(configuration(server.baseUrl, transport));
      const diagnostics: ModelAttemptDiagnostic[] = [];
      const retryState = { attempts: 0 };
      try {
        const outcome = collect(
          adapter.start(
            {
              system: 'Reply.',
              messages: [{ role: 'user', content: 'Continue.' }],
              tools: [],
              retryState,
              onAttemptDiagnostic: (diagnostic) => {
                diagnostics.push(diagnostic);
              }
            },
            new AbortController().signal
          )
        );
        if (exhausted)
          await expect(outcome).rejects.toMatchObject({
            code: error.code,
            publicMessage: error.message,
            retryable: true
          });
        else {
          const events = await outcome;
          expect(events).toContainEqual(
            expect.objectContaining({ type: 'text.completed', text: 'Recovered' })
          );
          expect(JSON.stringify(events)).not.toContain('discarded');
        }
        const attempts = exhausted ? 5 : 2;
        expect(transport === 'HTTP' ? httpRequests : server.requests.length).toBe(attempts);
        expect(retryState.attempts).toBe(attempts);
        expect(vi.mocked(waitForModelRetry).mock.calls.map(([, attempt]) => attempt)).toEqual(
          Array.from({ length: exhausted ? 4 : 1 }, (_, index) => index)
        );
        const failures = diagnostics.filter(({ state }) => state === 'FAILED');
        expect(failures).toHaveLength(exhausted ? 5 : 1);
        for (const [index, failure] of failures.entries())
          expect(failure).toMatchObject({
            attempt: index + 1,
            maxAttempts: 5,
            errorCode: error.code,
            semanticEventObserved: false,
            retryable: true,
            willRetry: index < 4
          });
        if (transport === 'WEBSOCKET') expect(server.connections()).toBe(attempts);
      } finally {
        await adapter.close();
      }
    });

    it('leaves post-semantic recovery to Runtime instead of replaying in Adapter', async () => {
      const events = [
        { type: 'response.output_text.delta', item_id: 'partial', delta: 'Partial' },
        { type: 'error', ...upstreamError }
      ];
      const server = await startResponsesWebSocketServer(events);
      servers.push(server.server);
      const fetch =
        transport === 'HTTP'
          ? vi
              .spyOn(globalThis, 'fetch')
              .mockResolvedValue(
                new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
              )
          : undefined;
      const adapter = new OpenAiResponsesAdapter(configuration(server.baseUrl, transport));
      const observed: ModelEvent[] = [];
      const retryState = { attempts: 0 };
      try {
        const outcome = (async () => {
          for await (const event of adapter.start(
            { system: 'Reply.', messages: [], tools: [], retryState },
            new AbortController().signal
          ))
            observed.push(event);
        })();
        await expect(outcome).rejects.toMatchObject({
          code: 'server_error',
          publicMessage: message,
          retryable: true
        });
        expect(observed).toContainEqual(
          expect.objectContaining({ type: 'text.delta', delta: 'Partial' })
        );
        expect(fetch?.mock.calls ?? server.requests).toHaveLength(1);
        expect(retryState.attempts).toBe(1);
        expect(waitForModelRetry).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    });

    it.each([
      { code: 'unknown_error', message: 'server_error: please retry.' },
      { code: 'authentication_error', message },
      { code: 'invalid_request_error', message },
      { code: 'server_error_extra', message },
      { code: 'SERVER_ERROR', message },
      { message: 'server_error' }
    ])('does not classify free text or another code: $code', async (error) => {
      const server = await startResponsesWebSocketServer([{ type: 'error', ...error }]);
      servers.push(server.server);
      const fetch =
        transport === 'HTTP'
          ? vi
              .spyOn(globalThis, 'fetch')
              .mockResolvedValue(
                new Response(`data: ${JSON.stringify({ type: 'error', ...error })}\n\n`)
              )
          : undefined;
      const adapter = new OpenAiResponsesAdapter(configuration(server.baseUrl, transport));
      try {
        await expect(
          collect(
            adapter.start(
              { system: 'Reply.', messages: [], tools: [] },
              new AbortController().signal
            )
          )
        ).rejects.toMatchObject({
          code: error.code ?? 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
          retryable: false
        });
        expect(fetch?.mock.calls ?? server.requests).toHaveLength(1);
        expect(waitForModelRetry).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    });
  }
);
