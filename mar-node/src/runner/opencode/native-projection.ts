import type {
  OpenCodeEvent,
  SessionMessageInfo,
  FormInfo1,
  ToolContent,
  ToolContent1
} from '@opencode/client';

function output(content: readonly (ToolContent | ToolContent1)[] | undefined) {
  return content?.map((c) => (c.type === 'text' ? c.text : '')).join('\n') ?? '';
}
function partID(message: string, index: number) {
  return `${message}:${index}`;
}
/** V2 orders content within each assistant message. Keep IDs identical on replay and live updates. */
export function projectMessages(sessionID: string, messages: SessionMessageInfo[]) {
  const rows: { info: Record<string, unknown>; parts: unknown[] }[] = [];
  let parentID: string | undefined;
  for (const m of messages) {
    const base = { sessionID, id: m.id, time: m.time };
    if (m.type === 'user' || m.type === 'compaction') {
      if (m.type === 'user' || m.reason === 'manual') parentID = m.id;
      const part = { sessionID, messageID: m.id, id: partID(m.id, 0) };
      rows.push({
        info: { ...base, role: 'user' },
        parts: [
          m.type === 'user'
            ? { ...part, type: 'text', text: m.text }
            : {
                ...part,
                type: 'compaction',
                auto: m.reason === 'auto',
                failed: m.status === 'failed'
              }
        ]
      });
      if (m.type === 'compaction' && m.status === 'completed')
        rows.push({
          info: {
            ...base,
            id: m.id + ':summary',
            role: 'assistant',
            summary: true,
            parentID: m.id,
            time: { ...m.time, completed: m.time.created }
          },
          parts: []
        });
    } else if (m.type === 'assistant') {
      const parts: unknown[] = m.content.map((c, i) => {
        const part = { sessionID, messageID: m.id, id: partID(m.id, i), type: c.type };
        if (c.type !== 'tool') return { ...part, text: c.text, time: { end: m.time.completed } };
        const state = c.state;
        return {
          ...part,
          id: partID(m.id, 0) + ':' + c.id,
          tool: c.name,
          callID: c.id,
          state: {
            ...state,
            time: { start: c.time.created, end: c.time.completed },
            output: 'content' in state ? output(state.content) : '',
            error: state.status === 'error' ? state.error.message : undefined
          }
        };
      });
      if (m.tokens)
        parts.push({
          sessionID,
          messageID: m.id,
          id: m.id + ':finish',
          type: 'step-finish',
          tokens: m.tokens
        });
      rows.push({
        info: {
          ...base,
          role: 'assistant',
          parentID,
          modelID: m.model.id,
          providerID: m.model.providerID,
          mode: m.agent,
          tokens: m.tokens,
          error: m.error && { message: m.error.message }
        },
        parts
      });
    } else if (m.type === 'idle') {
      rows.push({
        info: {
          ...base,
          role: 'idle',
          parentID,
          error:
            m.outcome === 'succeeded'
              ? undefined
              : { message: m.error?.message ?? 'OpenCode execution ' + m.outcome }
        },
        parts: []
      });
      parentID = undefined;
    }
  }
  return rows;
}

/** A subscription owns transient deltas. Only authoritative terminal execution events finish a Run. */
export async function* projectEvents(
  stream: AsyncIterable<OpenCodeEvent>,
  directory: string,
  requests: Map<string, string>,
  forms: Map<string, FormInfo1>,
  targetSession?: string
) {
  const compactions = new Map<string, string>();
  const parents = new Map<string, string>(),
    texts = new Map<string, string>(),
    tools = new Map<string, { name: string; input: unknown }>();
  for await (const e of stream) {
    if (e.type === 'server.connected') {
      yield e;
      continue;
    }
    if ('location' in e && e.location && e.location.directory !== directory) continue;
    if (targetSession !== undefined) {
      const id =
        e.type === 'form.created'
          ? e.data.form.sessionID
          : 'data' in e && e.data && 'sessionID' in e.data
            ? e.data.sessionID
            : undefined;
      if (id !== targetSession) continue;
    }
    if (e.type === 'form.created') {
      const f = e.data.form;
      forms.set(f.id, f);
      yield {
        type: 'question.asked',
        properties: {
          sessionID: f.sessionID,
          id: f.id,
          questions: f.fields.map((field) => ({
            question: field.title ?? field.description ?? f.title,
            multiple: field.type === 'multiselect',
            options:
              'options' in field
                ? field.options
                : field.type === 'boolean'
                  ? [{ label: 'true' }, { label: 'false' }]
                  : []
          }))
        }
      };
      continue;
    }
    if (e.type === 'form.replied' || e.type === 'form.cancelled') {
      forms.delete(e.data.id);
      continue;
    }
    if (e.type === 'permission.replied') {
      requests.delete(e.data.requestID);
      continue;
    }
    if (e.type === 'permission.asked') {
      const d = e.data;
      requests.set(d.id, d.sessionID);
      yield {
        type: e.type,
        properties: {
          sessionID: d.sessionID,
          id: d.id,
          permission: d.action,
          patterns: d.resources
        }
      };
      continue;
    }
    if (
      !('data' in e) ||
      !e.data ||
      !('sessionID' in e.data) ||
      typeof e.data.sessionID !== 'string'
    )
      continue;
    const { sessionID } = e.data;
    const info = (fields: Record<string, unknown>) => ({
      type: 'message.updated',
      properties: { info: { sessionID, ...fields } }
    });
    const part = (fields: Record<string, unknown>) => ({
      type: 'message.part.updated',
      properties: { part: { sessionID, ...fields } }
    });
    switch (e.type) {
      case 'session.execution.succeeded':
        yield { type: 'session.idle', properties: { sessionID } };
        break;
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        yield {
          type: 'session.error',
          properties: {
            sessionID,
            error: {
              message:
                e.type === 'session.execution.failed'
                  ? e.data.error.message
                  : 'OpenCode execution interrupted'
            }
          }
        };
        break;
      case 'session.inbox.delivered':
        parents.set(sessionID, e.data.inboxID);
        break;
      case 'session.step.started': {
        const d = e.data,
          id = d.assistantMessageID;
        yield info({
          role: 'assistant',
          id,
          parentID: parents.get(sessionID),
          time: { created: d.started },
          providerID: d.model.providerID,
          modelID: d.model.id
        });
        yield part({ type: 'step-start', messageID: id, id: id + ':start' });
        break;
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        const d = e.data;
        yield part({
          type: 'step-finish',
          messageID: d.assistantMessageID,
          id: d.assistantMessageID + ':finish',
          tokens: d.tokens
        });
        break;
      }
      case 'session.text.started':
      case 'session.reasoning.started':
      case 'session.text.delta':
      case 'session.reasoning.delta':
      case 'session.text.ended':
      case 'session.reasoning.ended': {
        const d = e.data,
          messageID = d.assistantMessageID,
          id = partID(messageID, d.ordinal),
          type = e.type.startsWith('session.text.') ? 'text' : 'reasoning';
        const text = 'text' in d ? d.text : 'delta' in d ? (texts.get(id) ?? '') + d.delta : '';
        if ('text' in d) texts.delete(id);
        else texts.set(id, text);
        if ('delta' in d)
          yield {
            type: 'message.part.delta',
            properties: { sessionID, messageID, partID: id, field: 'text', delta: d.delta }
          };
        yield part({
          type,
          id,
          messageID,
          text,
          time: 'text' in d ? { end: e.created } : { start: e.created }
        });
        break;
      }
      case 'session.tool.input.started':
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const d = e.data,
          messageID = d.assistantMessageID,
          id = partID(messageID, 0) + ':' + d.id;
        if ('name' in d) tools.set(id, { name: d.name, input: {} });
        const tool = tools.get(id);
        if (!tool) break;
        if ('input' in d) tool.input = d.input;
        const status =
          'error' in d
            ? 'error'
            : 'content' in d
              ? 'completed'
              : 'input' in d
                ? 'running'
                : 'pending';
        yield part({
          type: 'tool',
          id,
          messageID,
          callID: d.id,
          tool: tool.name,
          state: {
            status,
            input: tool.input,
            output: 'content' in d ? output(d.content) : '',
            error: 'error' in d ? d.error.message : undefined,
            metadata: 'metadata' in d ? d.metadata : undefined
          }
        });
        if (status === 'completed' || status === 'error') tools.delete(id);
        break;
      }
      case 'session.compaction.started': {
        const id = e.data.inputID ?? e.id;
        compactions.set(sessionID, id);
        yield info({ role: 'user', id });
        yield part({
          type: 'compaction',
          id: partID(id, 0),
          messageID: id,
          auto: e.data.reason === 'auto'
        });
        break;
      }
      case 'session.compaction.ended':
      case 'session.compaction.failed':
        if (e.type === 'session.compaction.failed') {
          yield {
            type: 'compaction.failed',
            properties: { sessionID, messageID: compactions.get(sessionID) }
          };
          compactions.delete(sessionID);
          break;
        }
        yield info({
          role: 'assistant',
          id: e.id,
          summary: true,
          parentID: compactions.get(sessionID),
          time: { created: e.created, completed: e.created }
        });
        compactions.delete(sessionID);
        yield part({
          type: 'step-finish',
          id: e.id + ':finish',
          messageID: e.id,
          tokens: e.data.tokens
        });
        break;
    }
  }
}
