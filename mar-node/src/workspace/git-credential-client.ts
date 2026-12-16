import { request } from 'node:http';

/** Only the authenticated Node-local credential broker is addressable by helpers. */
export async function gitCredentialRequest(
  path: '/credential' | '/ssh' | '/identity' | '/restore' | '/passphrase',
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const endpoint = new URL(process.env.MAR_GIT_ENDPOINT ?? '');
  const sandbox = endpoint.href === 'unix:/mar-git/broker.sock';
  if (
    (!sandbox && (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1')) ||
    !/^[a-f0-9]{64}$/u.test(process.env.MAR_GIT_TOKEN ?? '')
  )
    throw new Error('GIT_CREDENTIAL_CONTEXT_EXPIRED');
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request(
      {
        ...(sandbox
          ? { socketPath: endpoint.pathname }
          : { hostname: endpoint.hostname, port: endpoint.port }),
        path,
        method: 'POST',
        headers: {
          authorization: `Bearer ${process.env.MAR_GIT_TOKEN}`,
          'content-type': 'application/json'
        },
        signal: AbortSignal.timeout(10_000)
      },
      resolve
    );
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error('GIT_CREDENTIAL_CONTEXT_EXPIRED');
  }
  let body = '';
  response.setEncoding('utf8');
  for await (const chunk of response) body += chunk;
  return JSON.parse(body) as Record<string, unknown>;
}

export async function originalGitEnvironment(): Promise<NodeJS.ProcessEnv> {
  const result = await gitCredentialRequest('/restore', {});
  const environment = { ...process.env };
  for (const [name, value] of Object.entries(result.restore as Record<string, string | null>)) {
    if (value === null) delete environment[name];
    else environment[name] = value;
  }
  return environment;
}
