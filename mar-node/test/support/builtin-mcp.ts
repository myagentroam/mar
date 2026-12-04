import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function connectBuiltinMcp(
  endpoint: string,
  authorization: string,
  fetcher?: typeof fetch
) {
  const client = new Client({ name: 'builtin-mcp-fixture', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: { Authorization: authorization } },
      ...(fetcher === undefined ? {} : { fetch: fetcher })
    }) as Transport
  );
  return client;
}

export async function callBuiltinMcp(
  endpoint: string,
  authorization: string,
  name: string,
  args: Record<string, unknown>
) {
  const client = await connectBuiltinMcp(endpoint, authorization);
  try {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as { text: string }[])[0]!.text;
    return reply.isError ? { error: text } : { result: JSON.parse(text) as unknown };
  } finally {
    await client.close();
  }
}
