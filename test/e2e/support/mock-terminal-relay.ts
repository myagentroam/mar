import type { Page, WebSocketRoute } from '@playwright/test';
import {
  decodeTerminalMessage,
  encodeTerminalMessage,
  terminalDataFrameSchema,
  type TerminalDataFrame
} from '../../../packages/protocol/src/index.js';
import { NodeStreamMux } from '../../../packages/protocol/src/node-stream-mux.js';
import type { NodeStream } from '../../../packages/protocol/src/node-stream.js';
import { encodeNodeRelayHandshake } from '../../../packages/protocol/src/node-stream-wire.js';
import {
  readTerminalRecords,
  writeTerminalRecord
} from '../../../packages/protocol/src/terminal-stream.js';

export async function mockTerminalRelay(page: Page) {
  const tickets = new Map<string, { terminalId: string; afterSequence: number }>();
  const connections: { socket: WebSocketRoute; frames: TerminalDataFrame[] }[] = [];
  const streams = new Map<string, NodeStream>();
  const send = (stream: NodeStream, frame: TerminalDataFrame) =>
    stream.write(writeTerminalRecord(encodeTerminalMessage(frame)));

  await page.routeWebSocket('**/api/relay/node-1', (socket) => {
    const frames: TerminalDataFrame[] = [];
    connections.push({ socket, frames });
    const mux = new NodeStreamMux({
      maxStreams: 32,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        const attachment = tickets.get(grant);
        if (kind !== 'terminal' || !attachment) return;
        tickets.delete(grant);
        const { terminalId, afterSequence } = attachment;
        return async (stream) => {
          streams.set(terminalId, stream);
          try {
            await send(stream, { type: 'attach', terminalId, afterSequence });
            if (afterSequence === 0)
              await send(stream, {
                type: 'output',
                terminalId,
                sequence: 1,
                data: new TextEncoder().encode('replayed output\r\n')
              });
            for await (const record of readTerminalRecords(stream)) {
              frames.push(terminalDataFrameSchema.parse(decodeTerminalMessage(record)));
            }
          } finally {
            if (streams.get(terminalId) === stream) streams.delete(terminalId);
          }
        };
      }
    });
    socket.onMessage((bytes) => mux.receive(bytes));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });

  let ticketSequence = 0;
  return {
    ticket(terminalId: string, afterSequence: number): string {
      const ticket = `terminal-ticket-${++ticketSequence}`;
      tickets.set(ticket, { terminalId, afterSequence });
      return ticket;
    },
    frames: () => connections.at(-1)?.frames ?? [],
    count: () => connections.length,
    drop: () => connections.at(-1)?.socket.close({ code: 1011, reason: 'NETWORK_INTERRUPTED' }),
    async output(terminalId: string, data: string, sequence: number) {
      const stream = streams.get(terminalId);
      if (!stream) throw new Error(`Fixture Terminal is not attached: ${terminalId}`);
      await send(stream, {
        type: 'output',
        terminalId,
        sequence,
        data: new TextEncoder().encode(data)
      });
    }
  };
}
