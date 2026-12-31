import { miniAppRoundTripCommand } from './mini-app-chat.js';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { chmod, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Unseals fixture-owned snapshots without following template symlinks. */
export async function makeWritable(path: string): Promise<void> {
  const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (metadata === undefined || metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path)) await makeWritable(join(path, entry));
    return;
  }
  await chmod(path, 0o600);
}

export function templateDraft(nodeId: string, workspaceId: string, modelConfigId: string) {
  return {
    nodeId,
    workspaceId,
    name: 'Hosted E2E Template',
    description: 'Cross-module hosted conversation validation.',
    allowedModels: [{ modelId: modelConfigId, name: 'Hosted E2E' }],
    defaultModelId: modelConfigId,
    connectorIds: [],
    networkMode: 'NONE',
    quotas: {
      maxMemoryBytes: 1536 * 1024 * 1024,
      maxStorageBytes: 16 * 1024 * 1024,
      maxUploadBytes: 2 * 1024 * 1024
    }
  };
}

export async function startResponsesServer(
  requests: unknown[],
  workspace: string,
  tls?: { key: string; cert: string }
) {
  const briefing: { appId?: string } = {};
  const sandboxHomeCallId = 'hosted-home-check-1';
  const outputWorkResumeCallId = 'hosted-output-work-resume-2';
  const generatedImageCopyCallId = 'hosted-generated-image-copy-1';
  const templateSwitchCallId = 'hosted-template-switch-check-1';
  const sourceGuide = shellQuote(join(workspace, 'knowledge', 'guide.md'));
  const sourceTool = shellQuote(join(workspace, '.venv', 'bin', 'template-tool'));
  const sourceOutput = shellQuote(join(workspace, 'files', 'alias-result.txt'));
  const sandboxHomeCommand =
    `test "$HOME" = /home/mar && ` +
    `test ! -e "$HOME/sdk-home-marker.txt" && ` +
    `test -n "$HOSTED_PERSONAL" && test -z "$HOSTED_OTHER$HOSTED_NODE_ONLY" && ` +
    `git init -q /tmp/demo && git -C /tmp/demo remote add origin https://git.example.test/team/demo && ` +
    `test "$(git -C /tmp/demo config user.name)" = 'Hosted User' && ` +
    `grep -q '^name: cr-imagegen-imagegen$' /connectors/imagegen/skills/imagegen/SKILL.md && ` +
    `test ! -w /connectors/imagegen/skills/imagegen/SKILL.md && ` +
    `test "$(cat ${sourceGuide})" = 'template version one' && ` +
    `address_limit="$(ulimit -v)" && ` +
    `case "$address_limit" in unlimited) ;; *[!0-9]*|'') exit 73 ;; *) test "$address_limit" -ge 4194304 ;; esac && ` +
    `printf 'alias output\\n' > ${sourceOutput} && ` +
    `printf 'tmp-state' > /tmp/progress.txt && ` +
    `printf 'first-run-progress\\n' > /workspace/scratch/progress.txt && ` +
    `printf 'HOSTED_SANDBOX_HOME=%s\\nSDK_SESSION_HOME_MARKER=hidden\\n' "$HOME" && ` +
    `printf 'HOSTED_ALIAS_GUIDE=%s\\n' "$(cat ${sourceGuide})" && ` +
    `printf 'HOSTED_TEMPLATE_TOOL=%s\\n' "$(${sourceTool})" && ` +
    `printf 'HOSTED_ADDRESS_LIMIT=%s\\n' "$address_limit" && ` +
    `printf 'saved\\n' > "$HOME/sandbox-write-marker.txt"`;
  const handler: import('node:http').RequestListener = (request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const parsed = JSON.parse(body) as unknown;
      requests.push(parsed);
      const serialized = JSON.stringify(parsed);
      const requestsTemplateSwitchCheck =
        serialized.includes('验证切换模板') &&
        serialized.includes('"name":"run_command"') &&
        !serialized.includes(`"call_id":"${templateSwitchCallId}"`);
      const requestsSandboxHomeCheck =
        (serialized.includes('第一轮') || serialized.includes('release-smoke-tool')) &&
        serialized.includes('"name":"run_command"') &&
        !serialized.includes(`"call_id":"${sandboxHomeCallId}"`);
      const generatedImagesLogicalPath =
        /\/home\/mar\/\.mar\/agent\/sessions\/[A-Za-z0-9._:-]+\/generated_images/u.exec(
          serialized
        )?.[0];
      const requestsGeneratedImageCopy =
        serialized.includes('复制之前生成的图片') &&
        serialized.includes('"name":"run_command"') &&
        !serialized.includes(`"call_id":"${generatedImageCopyCallId}"`);
      const requestsOutputWorkResume =
        serialized.includes('第二轮') &&
        serialized.includes('"name":"run_command"') &&
        !serialized.includes(`"call_id":"${outputWorkResumeCallId}"`);
      // The TTS handle can resolve only its own fixture key. Never echo a handle or response body.
      const checkBinding = shellQuote(
        'const { NODE_CONNECTOR_ENDPOINT, NODE_CONNECTOR_MAR_VOICE_TTS_HANDLE } = process.env;' +
          'const read = name => fetch(NODE_CONNECTOR_ENDPOINT + "/credentials/" + name, ' +
          '{ redirect: "error", headers: { Authorization: "Bearer " + NODE_CONNECTOR_MAR_VOICE_TTS_HANDLE } });' +
          'if ((await read("ttsApiKey")).status !== 200 || (await read("asrApiKey")).status !== 404) process.exit(73);'
      );
      const outputWorkResumeCommand =
        `test -z "$HOSTED_PERSONAL" && ` +
        `test "$(cat /tmp/progress.txt)" = 'tmp-state' && ` +
        `test "$(cat /workspace/scratch/progress.txt)" = 'first-run-progress' && ` +
        `node /connectors/custom-*/skills/tts/scripts/mar-voice-tts.mjs --list-voices | grep -q '"defaultVoice":"cedar"' && ` +
        `node --input-type=module -e ${checkBinding} && ` +
        `printf 'HOSTED_OUTPUT_WORK_RESUME=ok\\n'`;
      const generatedImageCopyCommand =
        generatedImagesLogicalPath === undefined
          ? 'exit 71'
          : `test ! -e ${shellQuote(`${generatedImagesLogicalPath}/../private-session-marker.txt`)} && ` +
            `if printf 'changed\\n' > ${shellQuote(`${generatedImagesLogicalPath}/previous.png`)} 2>/dev/null; then exit 72; fi && ` +
            `cp ${shellQuote(`${generatedImagesLogicalPath}/previous.png`)} /workspace/files/copied-previous.png && ` +
            `cmp ${shellQuote(`${generatedImagesLogicalPath}/previous.png`)} /workspace/files/copied-previous.png && ` +
            `printf 'HOSTED_GENERATED_IMAGE_COPY=ok\\n'`;
      const delivery = /marapp callback ([0-9a-f-]{36})/u.exec(serialized)?.[1];
      const appCommand = (id: string, command: string) =>
        delivery &&
        serialized.includes('mini-app-callback-fixture') &&
        !serialized.includes(id) &&
        serialized.includes('"name":"run_command"')
          ? {
              type: 'response.output_item.done',
              item: {
                id: 'function-' + requests.length,
                type: 'function_call',
                call_id: id,
                name: 'run_command',
                arguments: JSON.stringify({ command })
              }
            }
          : undefined;
      const createApp = appCommand(
        'mini-app-fixture-save',
        miniAppRoundTripCommand(delivery ?? '')
      );
      const callback = serialized.includes('MARAPP_ROUNDTRIP_OK')
        ? appCommand(
            'mini-app-fixture-result',
            `printf '{"ok":true}' | marapp callback ${delivery} --status success --stdin`
          )
        : undefined;
      const memoryTool = serialized.includes('"name":"submit_cues"')
        ? 'submit_cues'
        : serialized.includes('"name":"finish_profile"')
          ? serialized.includes('Project decision fixture') &&
            serialized.includes('Hosted memory fixture')
            ? 'finish_profile'
            : 'edit_items'
          : undefined;
      const memoryCall = memoryTool
        ? {
            type: 'response.output_item.done',
            item: {
              id: 'function-' + requests.length,
              type: 'function_call',
              call_id: 'memory-' + requests.length,
              name: memoryTool,
              arguments: JSON.stringify(
                memoryTool === 'submit_cues'
                  ? {
                      project: {
                        cues: [
                          {
                            content: 'Research decision',
                            keywords: ['research'],
                            messages: [1],
                            updateSummary: true
                          }
                        ],
                        retire: []
                      },
                      personal: {
                        cues: [
                          {
                            content: 'Fixture preference',
                            keywords: ['fixture'],
                            messages: [1],
                            updateSummary: true
                          }
                        ],
                        retire: []
                      }
                    }
                  : memoryTool === 'edit_items'
                    ? {
                        personal: [
                          { section: 'workflow', replace: [], items: ['Hosted memory fixture'] }
                        ],
                        project: [
                          { section: 'decisions', replace: [], items: ['Project decision fixture'] }
                        ]
                      }
                    : {}
              )
            }
          }
        : undefined;
      const commandCall = requestsGeneratedImageCopy
        ? {
            type: 'response.output_item.done',
            item: {
              id: `function-${requests.length}`,
              type: 'function_call',
              call_id: generatedImageCopyCallId,
              name: 'run_command',
              arguments: JSON.stringify({
                action: 'start',
                command: generatedImageCopyCommand,
                yieldMs: 5_000
              })
            }
          }
        : requestsOutputWorkResume
          ? {
              type: 'response.output_item.done',
              item: {
                id: `function-${requests.length}`,
                type: 'function_call',
                call_id: outputWorkResumeCallId,
                name: 'run_command',
                arguments: JSON.stringify({
                  action: 'start',
                  command: outputWorkResumeCommand,
                  yieldMs: 5_000
                })
              }
            }
          : requestsSandboxHomeCheck
            ? {
                type: 'response.output_item.done',
                item: {
                  id: `function-${requests.length}`,
                  type: 'function_call',
                  call_id: sandboxHomeCallId,
                  name: 'run_command',
                  arguments: JSON.stringify({
                    action: 'start',
                    command: serialized.includes('release-smoke-tool')
                      ? `test "$HOME" = /home/mar && test -f /workspace/smoke.txt && printf 'RELEASE_HOSTED_SANDBOX_OK\\n'`
                      : sandboxHomeCommand,
                    yieldMs: 5_000
                  })
                }
              }
            : undefined;
      const toolList = JSON.stringify((parsed as { tools?: unknown }).tools ?? []);
      const canSchedule = serialized.includes('Tool automation: [deferred]');
      const notify =
        // Earlier turns may still contain the deferred automation catalog.
        !!briefing.appId &&
        serialized.includes('Hosted automation report') &&
        toolList.includes('mar_send_notification') &&
        !serialized.includes('"call_id":"chat-notice"');
      const schedule =
        serialized.includes('成员恢复轮') &&
        canSchedule &&
        !serialized.includes('"call_id":"chat-schedule"') &&
        !serialized.includes('删除后保留轮');
      const discoverAutomation =
        schedule && !serialized.includes('"call_id":"find-automation"')
          ? {
              type: 'response.output_item.done',
              item: {
                id: `function-${requests.length}`,
                type: 'tool_search_call',
                execution: 'client',
                call_id: 'find-automation',
                arguments: { query: 'automation' }
              }
            }
          : undefined;
      const report =
        notify && briefing.appId && toolList.includes('"name":"run_command"')
          ? [
              { key: 'report/today', value: { title: 'Daily report' } },
              { key: '$indicator', value: { text: '1', status: 'info' } }
            ].find(({ key }) => !serialized.includes('"call_id":"report-' + key + '"'))
          : undefined;
      const reportCall = report
        ? {
            type: 'response.output_item.done',
            item: {
              id: 'function-' + requests.length,
              type: 'function_call',
              call_id: 'report-' + report.key,
              name: 'run_command',
              arguments: JSON.stringify({
                command: `printf %s ${shellQuote(JSON.stringify(report.value))} | marapp data set ${briefing.appId} ${shellQuote(report.key)} --revision 0 --stdin`
              })
            }
          }
        : undefined;
      const toolCall =
        memoryCall ??
        createApp ??
        callback ??
        reportCall ??
        commandCall ??
        discoverAutomation ??
        (notify || schedule
          ? {
              type: 'response.output_item.done',
              item: {
                id: `function-${requests.length}`,
                type: 'function_call',
                call_id: notify ? 'chat-notice' : 'chat-schedule',
                name: notify ? 'mar_send_notification' : 'automation',
                arguments: JSON.stringify(
                  notify
                    ? {
                        message: 'Hosted news ready',
                        title: 'Briefing',
                        label: 'urgent',
                        permission: { action: 'ask', reason: 'Confirm sending the briefing.' }
                      }
                    : {
                        action: 'create',
                        name: 'Morning briefing',
                        objective: 'Hosted automation report',
                        triggers: [{ kind: 'daily', time: '09:00' }]
                      }
                )
              }
            }
          : undefined);
      const text = serialized.includes('验证切换模板')
        ? 'Switched template reply'
        : serialized.includes('删除后保留轮')
          ? 'Retained after delete reply'
          : serialized.includes('成员恢复轮')
            ? 'Recovered member reply'
            : serialized.includes('第二轮')
              ? 'Second hosted reply'
              : serialized.includes('复制之前生成的图片')
                ? 'Copied previous generated image'
                : serialized.includes('第一轮')
                  ? 'First hosted reply'
                  : 'Hosted conversation';
      const requestNumber = requests.length;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        [
          { type: 'response.created', response: { id: `response-${requestNumber}` } },
          ...(requestsTemplateSwitchCheck
            ? [
                {
                  type: 'response.output_item.done',
                  item: {
                    id: `function-${requests.length}`,
                    type: 'function_call',
                    call_id: templateSwitchCallId,
                    name: 'run_command',
                    arguments: JSON.stringify({
                      action: 'start',
                      command: `test "$(cat ${sourceGuide})" = 'switched template guide' && test -f ${sourceOutput} && printf 'HOSTED_SWITCH_GUIDE=%s\\n' "$(cat ${sourceGuide})"`,
                      yieldMs: 5_000
                    })
                  }
                }
              ]
            : toolCall === undefined
              ? [
                  {
                    type: 'response.output_item.added',
                    item: {
                      id: `message-${requestNumber}`,
                      type: 'message',
                      role: 'assistant',
                      phase: 'final_answer'
                    }
                  },
                  {
                    type: 'response.output_text.delta',
                    item_id: `message-${requestNumber}`,
                    phase: 'final_answer',
                    delta: text
                  },
                  {
                    type: 'response.output_text.done',
                    item_id: `message-${requestNumber}`,
                    phase: 'final_answer',
                    text
                  }
                ]
              : [toolCall]),
          {
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 10,
                output_tokens: 3,
                input_tokens_details: {}
              }
            }
          }
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
      );
    });
  };
  const server = tls === undefined ? createServer(handler) : createHttpsServer(tls, handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('FAKE_MODEL_UNAVAILABLE');
  return {
    server,
    briefing,
    baseUrl: `${tls === undefined ? 'http' : 'https'}://127.0.0.1:${address.port}`
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
