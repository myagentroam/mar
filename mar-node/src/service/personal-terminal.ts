import type { IncomingMessage, ServerResponse } from 'node:http';
import { personalTerminalSchema } from '@myagentroam/protocol';
import { readTerminalRecords, writeTerminalRecord } from '@myagentroam/protocol/terminal-stream';
import { connectCliNodeRelay } from '@myagentroam/marctl/src/node-relay.mjs';
import type { Marctl } from '../hosting/marctl.js';
import { z } from 'zod';

/** A Run owns the attached relay. Admission expires, but an attached terminal has no command deadline. */
export async function relayPersonalTerminal(
  req: IncomingMessage,
  res: ServerResponse,
  serverUrl: string,
  invoke: Marctl,
  signal: AbortSignal
) {
  const records = readTerminalRecords(req);
  const first = await records.next();
  if (first.done) throw new Error('TERMINAL_OPEN_INVALID');
  const target = personalTerminalSchema.parse(JSON.parse(Buffer.from(first.value).toString()));
  const computer = req.url === '/computer';
  if (computer && (target.command !== undefined || target.copy !== undefined))
    throw Error('TERMINAL_OPEN_INVALID');
  const { terminalId, ticket } = z
    .object({ terminalId: z.string().min(1).max(128), ticket: z.string().uuid() })
    .parse(
      await invoke(
        computer ? { action: 'computer', nodeId: target.nodeId } : { action: 'terminal', target },
        signal
      )
    );
  const admission = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const path = await connectCliNodeRelay(
    { serverUrl, nodeId: target.nodeId, terminalTicket: ticket },
    admission
  );
  const close = () => path.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    const stream = await path.openStream({ kind: 'terminal', grant: ticket }, admission);
    if (!stream) throw new Error('TERMINAL_ATTACH_INVALID');
    res.writeHead(200, { 'x-terminal-id': terminalId });
    res.flushHeaders();
    const upload = async () => {
      for await (const record of records) await stream.write(writeTerminalRecord(record));
      await stream.endWrite();
    };
    void upload().catch(close);
    for await (const bytes of stream)
      await new Promise<void>((resolve, reject) =>
        res.write(bytes, (error) => (error ? reject(error) : resolve()))
      );
    res.end();
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
