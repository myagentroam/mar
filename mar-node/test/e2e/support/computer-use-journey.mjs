import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { copyFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

// Isolated acceptance only: real Node Runner, SDK and MCP entry over the Cua
// Driver; the HTTP model is scripted so the desktop journey is deterministic.
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const { output, nodeDist, runtime, code, cancelCode } = config;
const home = join(output, 'isolated-home');
await mkdir(home);
process.env.HOME = home;
process.env.USERPROFILE = home;
const load = (file) => import(pathToFileURL(join(nodeDist, file)).href);
const { MarAgentManagedRunController, resolveRunModels } = await load(
  'runner/mar-agent/managed-run-controller.js'
);
const { MarAgentRunner } = await load('runner/mar-agent-runner.js');
const { MarComputerUseProvider } = await load('runner/mar-agent/computer-use.js');
const { ComputerUseDesktopLeaseService } = await load('computer-use/session.js');
const lease = new ComputerUseDesktopLeaseService();
const assertDesktopReleased = () => lease.acquire()();
// `runtime` is the activated managed runtime directory (manifest.json inside).
const { CuaDriverAdapter } = await load('computer-use/cua-adapter.js');
const provider = new MarComputerUseProvider(() => true, {
  lease,
  createAdapter: () => new CuaDriverAdapter({ runtimeDirectory: runtime })
});
const events = [],
  results = [],
  pictures = [];
let stage = 0,
  taskId,
  controller,
  cancelling = false,
  explicitCancel = false,
  cancelled = false;
let runId = 'async-normal',
  nativeSessionId,
  modelRequests = 0,
  terminalStatus;
async function waitForCancelWitness() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const log = await readFile(join(config.fixtureDir, 'fixture-events.log'), 'utf8');
    if (/CLICK count=2\b/u.test(log)) return;
    await delay(50);
  }
  throw new Error('The fixture did not observe the dispatched cancel-test script');
}
function reply(response, tool, args) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, data) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: `message-${modelRequests}`,
      type: 'message',
      role: 'assistant',
      model: 'fixture',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 0 }
    }
  });
  send('content_block_start', {
    index: 0,
    content_block: tool
      ? { type: 'tool_use', id: `tool-${modelRequests}`, name: tool, input: {} }
      : { type: 'text', text: '' }
  });
  send('content_block_delta', {
    index: 0,
    delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(args) }
      : { type: 'text_delta', text: 'Verified.' }
  });
  send('content_block_stop', { index: 0 });
  send('message_delta', {
    delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 12 }
  });
  send('message_stop', {});
  response.end();
}
const server = createServer(async (request, response) => {
  try {
    if (request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      return response.end(pictures.at(-1));
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert(Array.isArray(body.messages));
    assert(++modelRequests <= 12, 'bounded model request budget');
    const step = stage++;
    if (cancelling) {
      if (step === 0)
        return reply(response, 'mcp__mar_computer__exec', {
          code: cancelCode,
          yieldMs: 0,
          timeoutMs: 30000
        });
      if (explicitCancel && step === 2)
        return reply(response, 'mcp__mar_computer__exec', { code: '' });
      if (explicitCancel && step === 3) return reply(response);
      assert.equal(step, 1);
      // RUNNING may still be preparing the Driver. On Windows, cancel only
      // after the fixture observed a native action from this same script.
      if (explicitCancel && config.fixtureDir) await waitForCancelWitness();
      else await delay(500);
      return reply(response, 'mcp__mar_computer__wait', {
        taskId,
        yieldMs: 10000,
        ...(explicitCancel ? { action: 'cancel' } : {})
      });
    }
    if (step === 0) return reply(response, 'mcp__mar_computer__exec', { code: '' });
    // One script body: the whole desktop journey lives inside `code`.
    if (step === 1)
      return reply(response, 'mcp__mar_computer__exec', { code, yieldMs: 0, timeoutMs: 60000 });
    // Independent work while the desktop script is still running: the model
    // calls a non-desktop tool, so MAR must interleave it with the live task.
    // The script keeps running; the assertion below checks that overlap.
    if (step === 2) {
      assert(
        body.tools?.some((tool) => tool.name === 'run_command'),
        `missing run_command: ${JSON.stringify(body.tools?.map((tool) => tool.name))}`
      );
      return reply(response, 'run_command', { command: 'echo 33896' });
    }
    if (step === 3) {
      assert(
        JSON.stringify(body.messages.at(-1)).includes('33896'),
        'the independent tool did not return successfully to the model'
      );
      return reply(response, 'mcp__mar_computer__wait', { taskId, yieldMs: 10000 });
    }
    assert.equal(step, 4);
    reply(response);
  } catch (error) {
    events.push({ phase: 'fixture-error', message: error.message });
    controller.cancel(runId, 'CANCEL');
    response.writeHead(500);
    response.end('Fixture failed.');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const bind = provider.bind.bind(provider);
provider.bind = async (input) => {
  assert(input.signal instanceof AbortSignal, 'Runner must supply the Execution signal');
  const binding = await bind(input);
  assert(binding);
  return {
    ...binding,
    call: async (call, signal) => {
      const pending = binding.call(call, signal);
      if (cancelling && !explicitCancel && call.name === 'mcp__mar_computer__wait') {
        cancelled = controller.cancel(runId, 'CANCEL');
      }
      let result;
      try {
        result = await pending;
      } catch (error) {
        results.push({ runId, tool: call.name, code: error.code });
        throw error;
      }
      results.push({
        runId,
        tool: call.name,
        codeLength:
          typeof call.arguments?.code === 'string' ? call.arguments.code.length : undefined,
        data: result.data,
        content: result.content
      });
      if (result.data.taskId) taskId = result.data.taskId;

      for (const image of result.images ?? []) {
        const bytes = Buffer.from(image.dataBase64, 'base64');
        pictures.push(bytes);
        await writeFile(join(output, `runner-image-${pictures.length}.png`), bytes, { flag: 'wx' });
      }
      const script = result.data.script;
      if (!cancelling && script?.ok) {
        assert.equal(script.indicatorWarning, undefined, result.content);
        assert.equal(script.savedImages.length, 2);
        assert.equal(script.value.savedDesktop, script.savedImages[1].path);
        for (const [index, capture] of script.savedImages.entries()) {
          const saved = await readFile(capture.path);
          assert.deepEqual(saved, pictures[index]);
        }
        await copyFile(script.value.savedDesktop, join(output, 'saved-desktop.png'));
      }
      return result;
    }
  };
};
const active = new Set();
const host = {
  executionAccepted: (id) => active.add(id),
  isExecutionActive: (id) => active.has(id),
  adopt() {},
  promote(_id, nativeId) {
    nativeSessionId = nativeId;
  },
  customTitle() {
    return 'Async acceptance';
  },
  async syncTitle() {},
  emit(_id, event, payload, status) {
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(status)) {
      terminalStatus = status;
      active.delete(_id);
    }
    if (event === 'run.failed') events.push({ event, payload });
  },
  emitItem(_id, item) {
    if (item.kind === 'error') events.push({ phase: 'runner-error', payload: item.payload });
  },
  run() {},
  commandState() {},
  setCommandState() {},
  clearCommandState() {},
  commandStates() {
    return [];
  },
  async webSearch() {
    throw new Error('Unexpected web search');
  }
};
controller = new MarAgentManagedRunController(new MarAgentRunner(), host, {
  computerUse: provider,
  generateTitle: async () => undefined,
  publishModelResource: async (resource) => ({
    url: `${baseUrl}/images/${resource.resourceId}`,
    urlExpiresAt: Date.now() + 60000
  })
});
const configuration = {
  id: 'fixture',
  name: 'Fixture',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl,
  credential: { type: 'INLINE_API_KEY', value: 'fixture-not-a-credential' },
  modelId: 'fixture',
  contextWindowTokens: 200000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT', 'IMAGE'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};
const model = resolveRunModels(configuration, [configuration])[0];
const input = {
  sessionId: 'cu-acceptance',
  input: 'Complete the bounded desktop task, perform independent work, wait and inspect.',
  cwd: output,
  model,
  models: [model],
  effort: '',
  access: 'full-access',
  mode: 'run',
  mcpServers: [],
  images: [],
  computerUseEnabled: true
};
const watchdog = setTimeout(() => controller.cancel(runId, 'CANCEL'), 45000);
try {
  await controller.run({ ...input, runId });
  assert.equal(terminalStatus, 'SUCCEEDED', JSON.stringify(events));
  assert.equal(stage, 5);
  assert(results.some((r) => r.data?.status === 'RUNNING'));
  const finished = results.filter(
    (r) => r.tool.endsWith('__wait') && r.data.outcome === 'SUCCEEDED'
  );
  assert(finished.length > 0);
  // The script asked for the primary display and one window picture; both PNG
  // attachments must reach the model through the real MCP result.
  assert.equal(pictures.length, 2);
  const normalPictures = pictures.slice();
  for (const picture of pictures) assert.equal(picture.subarray(1, 4).toString('ascii'), 'PNG');
  const exec = finished.find((r) => r.data.script?.ok === true);
  assert(exec, 'the desktop script did not report success');
  for (const capture of exec.data.script.savedImages)
    await assert.rejects(readFile(capture.path), { code: 'ENOENT' });
  const ops = exec.data.script.calls.map((row) => row.op);
  assert(ops.includes('mar.screenshot'), `missing mar.screenshot row: ${ops.join(',')}`);
  assert(ops.includes('get_window_state'), `missing get_window_state row: ${ops.join(',')}`);
  // Every row is the Driver receipt, so a refusal keeps its own detail.
  for (const row of exec.data.script.calls)
    assert.equal(typeof row.call, 'number', 'Driver call sequence number was dropped');
  assertDesktopReleased();
  cancelling = true;
  explicitCancel = true;
  stage = 0;
  runId = 'explicit-cancel';
  terminalStatus = undefined;
  await controller.run({ ...input, runId, externalSessionId: nativeSessionId });
  assert.equal(terminalStatus, 'SUCCEEDED', JSON.stringify(events));
  assert(
    results.some(
      (r) =>
        r.runId === runId &&
        r.data?.stopReason === 'CANCELLED' &&
        r.data.script?.value === 'finished' &&
        r.data.script.savedImages?.length === 1
    )
  );
  assertDesktopReleased();
  explicitCancel = false;
  stage = 0;
  runId = 'async-cancel';
  terminalStatus = undefined;
  await controller.run({ ...input, runId, externalSessionId: nativeSessionId });
  assert(cancelled, 'Run cancellation was not accepted');
  assert.equal(terminalStatus, 'CANCELLED', JSON.stringify(events));
  assert(results.some((r) => r.runId === runId && r.code === 'COMPUTER_WAIT_CANCELLED'));
  // A stopped Run cannot read its terminal receipt; the explicit cancel above
  // proves the receipt remains available while the binding is open.
  assertDesktopReleased();
  await controller.dispose();
  // The fixture process owns the desktop side of the evidence, so its log is
  // folded into the same report the test asserts over.
  let fixtureLog = [];
  try {
    fixtureLog = (await readFile(join(config.fixtureDir, 'fixture-events.log'), 'utf8'))
      .split(/\r?\n/u)
      .filter(Boolean);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await writeFile(
    join(output, 'runner-report.json'),
    JSON.stringify(
      {
        scope:
          'real ManagedRunController + SDK + HTTP scripted model + MCP Computer Use entry over the Cua Driver; desktop determined by the supplied managed runtime',
        modelRequests,
        results,
        events,
        fixtureLog,
        images: normalPictures.map((bytes) => ({
          bytes: bytes.length,
          magic: bytes.subarray(1, 4).toString('ascii'),
          width: bytes.readUInt32BE(16),
          height: bytes.readUInt32BE(20)
        })),
        leaseReleased: true,
        executionCancellation: true
      },
      null,
      2
    ),
    { flag: 'wx' }
  );
  console.log('RUNNER_JOURNEY_OK');
} finally {
  clearTimeout(watchdog);
  await controller.dispose();
  await writeFile(
    join(output, 'runner-diagnostics.json'),
    JSON.stringify({ modelRequests, results, events, terminalStatus }, null, 2)
  );
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
