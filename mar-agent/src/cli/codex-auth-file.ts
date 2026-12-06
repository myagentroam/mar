import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AgentError,
  SecretValue,
  type ModelCredential,
  type ModelCredentialAcquireReason,
  type ModelCredentialProvider
} from '../index.js';
import { productUserAgent } from '../network/product-user-agent.js';

const MAX_AUTH_FILE_BYTES = 1024 * 1024;
const TOKEN_MAX_BYTES = 131_072;
const AUTH_FALLBACK_LIFETIME_MS = 8 * 24 * 60 * 60 * 1000;
const executeFile = promisify(execFile);

const authFileSchema = z
  .object({
    auth_mode: z.literal('chatgpt'),
    OPENAI_API_KEY: z.union([z.null(), z.literal('')]).optional(),
    tokens: z
      .object({
        id_token: z.string().min(1).max(TOKEN_MAX_BYTES),
        access_token: z.string().min(1).max(TOKEN_MAX_BYTES),
        refresh_token: z.string().min(1).max(TOKEN_MAX_BYTES),
        account_id: z.string().trim().min(1).max(512).optional()
      })
      .strict(),
    last_refresh: z.string().datetime({ offset: true }).optional()
  })
  .strict();

export class CodexAuthFileCredentialProvider implements ModelCredentialProvider {
  readonly #path: string;
  #cached: ModelCredential | undefined;
  #invalidatedRevision: number | undefined;
  #closed = false;

  constructor(path: string) {
    if (!path)
      throw new AgentError(
        'MAR_AGENT_CREDENTIAL_FILE_INVALID',
        'Codex auth file path is required.'
      );
    this.#path = path;
  }

  async acquire(reason: ModelCredentialAcquireReason): Promise<ModelCredential> {
    this.#assertOpen();
    const content = await readSecureAuthFile(this.#path);
    // A read that outlives close must not repopulate the credential cache.
    this.#assertOpen();
    const parsed = parseAuthFile(content);
    const cached = this.#cached;
    const force =
      reason === 'UNAUTHORIZED' ||
      (cached !== undefined && this.#invalidatedRevision === cached.revision);
    const cachedAccount = cached?.headers['ChatGPT-Account-ID'];
    if (
      !force &&
      cached !== undefined &&
      cachedAccount instanceof SecretValue &&
      cachedAccount.reveal() === parsed.accountId &&
      cached.bearer.reveal() === parsed.accessToken &&
      cached.expiresAt === parsed.expiresAt
    )
      return cached;

    const revision = (cached?.revision ?? 0) + 1;
    const credential: ModelCredential = {
      revision,
      expiresAt: parsed.expiresAt,
      bearer: new SecretValue(parsed.accessToken),
      headers: {
        'ChatGPT-Account-ID': new SecretValue(parsed.accountId),
        originator: 'myagentroam',
        'user-agent': productUserAgent()
      }
    };
    this.#cached = credential;
    this.#invalidatedRevision = undefined;
    return credential;
  }

  #assertOpen(): void {
    if (this.#closed)
      throw new AgentError(
        'MAR_AGENT_CREDENTIAL_FILE_INVALID',
        'Codex auth file provider is closed.'
      );
  }

  invalidate(revision: number): void {
    if (this.#cached?.revision === revision) this.#invalidatedRevision = revision;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#cached = undefined;
    this.#invalidatedRevision = undefined;
  }
}

async function readSecureAuthFile(path: string): Promise<Uint8Array> {
  if (process.platform === 'win32') return readWindowsAuthFile(path);
  // Inspect the same descriptor that will be read; nonblocking open rejects pipes safely.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags).catch((cause) => {
    throw unsafeFile(cause);
  });
  try {
    assertSafeMetadata(await handle.stat());
    return await readBoundedFile(handle);
  } finally {
    await handle.close();
  }
}

async function readBoundedFile(handle: FileHandle): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= MAX_AUTH_FILE_BYTES) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_AUTH_FILE_BYTES + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  if (total > MAX_AUTH_FILE_BYTES) throw unsafeFile();
  return Buffer.concat(chunks, total);
}

function assertSafeMetadata(metadata: Stats): void {
  const currentUid = process.getuid?.();
  const mode = metadata.mode & 0o777;
  if (
    !metadata.isFile() ||
    metadata.size <= 0 ||
    metadata.size > MAX_AUTH_FILE_BYTES ||
    currentUid === undefined ||
    metadata.uid !== currentUid ||
    (mode !== 0o400 && mode !== 0o600)
  )
    throw unsafeFile();
}

async function readWindowsAuthFile(path: string): Promise<Uint8Array> {
  // Read the ACL of the file handle supplying the bytes; path metadata cannot bind the two.
  const script = `
$ErrorActionPreference = 'Stop'
$path = $env:MAR_AGENT_CODEX_AUTH_FILE_PATH
if ([string]::IsNullOrWhiteSpace($path)) { throw 'Missing auth file path.' }
$path = [IO.Path]::GetFullPath($path)
$attributes = [IO.File]::GetAttributes($path)
if ($attributes -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) {
  throw 'Unsafe auth file type.'
}
$file = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
  $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $sidType = [System.Security.Principal.SecurityIdentifier]
  $acl = $file.GetAccessControl()
  $allowed = @($current, 'S-1-5-18', 'S-1-5-32-544')
  if ($allowed -notcontains $acl.GetOwner($sidType).Value) { throw 'Unsafe auth file owner.' }
  foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
    if ($rule.AccessControlType -eq 'Allow' -and $allowed -notcontains $rule.IdentityReference.Value) {
      throw 'Unsafe auth file access rule.'
    }
  }
  $length = $file.Length
  if ($length -lt 1 -or $length -gt ${MAX_AUTH_FILE_BYTES}) { throw 'Invalid auth file size.' }
  $bytes = [byte[]]::new([int] $length)
  $offset = 0
  while ($offset -lt $bytes.Length) {
    $read = $file.Read($bytes, $offset, $bytes.Length - $offset)
    if ($read -eq 0) { throw 'Incomplete auth file.' }
    $offset += $read
  }
  [Console]::Write([Convert]::ToBase64String($bytes))
} finally {
  $file.Dispose()
}
`;
  try {
    const { stdout } = await executeFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        maxBuffer: Math.ceil(MAX_AUTH_FILE_BYTES / 3) * 4,
        env: {
          ...process.env,
          MAR_AGENT_CODEX_AUTH_FILE_PATH: path
        }
      }
    );
    const content = Buffer.from(stdout, 'base64');
    if (content.length === 0 || content.length > MAX_AUTH_FILE_BYTES) throw unsafeFile();
    return content;
  } catch {
    // An exec error can contain stdout; never attach credential bytes to it.
    throw unsafeFile();
  }
}

function parseAuthFile(content: Uint8Array): {
  readonly accessToken: string;
  readonly accountId: string;
  readonly expiresAt: number;
} {
  let raw: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    raw = JSON.parse(text);
  } catch {
    // A parser error can quote credential bytes in its message.
    throw invalidFile();
  }
  const result = authFileSchema.safeParse(raw);
  if (!result.success) throw invalidFile();
  const claims = jwtClaims(result.data.tokens.id_token);
  const auth = record(claims['https://api.openai.com/auth']);
  const claimAccountId = boundedString(auth['chatgpt_account_id'], 512);
  if (claimAccountId === undefined) throw invalidFile();
  if (
    result.data.tokens.account_id !== undefined &&
    result.data.tokens.account_id !== claimAccountId
  )
    throw invalidFile();
  const tokenExpiration = jwtExpiration(result.data.tokens.access_token);
  const fallbackExpiration =
    result.data.last_refresh === undefined
      ? undefined
      : Date.parse(result.data.last_refresh) + AUTH_FALLBACK_LIFETIME_MS;
  const expiresAt = tokenExpiration ?? fallbackExpiration;
  if (expiresAt === undefined) throw invalidFile();
  if (expiresAt <= Date.now())
    throw new AgentError(
      'MAR_AGENT_MODEL_AUTH_FAILED',
      'Codex auth file access credential is expired.'
    );
  void result.data.tokens.refresh_token;
  return {
    accessToken: result.data.tokens.access_token,
    accountId: result.data.tokens.account_id ?? claimAccountId,
    expiresAt
  };
}

function jwtClaims(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) throw invalidFile();
  const decoded = Buffer.from(parts[1]!, 'base64url');
  if (decoded.byteLength === 0 || decoded.byteLength > TOKEN_MAX_BYTES) throw invalidFile();
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
    return record(value);
  } catch {
    throw invalidFile();
  }
}

function jwtExpiration(token: string): number | undefined {
  const expiration = jwtClaims(token)['exp'];
  if (expiration === undefined) return undefined;
  const milliseconds =
    typeof expiration === 'number' && Number.isSafeInteger(expiration) && expiration > 0
      ? expiration * 1000
      : Number.NaN;
  if (!Number.isSafeInteger(milliseconds)) throw invalidFile();
  return milliseconds;
}

function boundedString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maximum ? normalized : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function unsafeFile(cause?: unknown): AgentError {
  return new AgentError(
    'MAR_AGENT_CREDENTIAL_FILE_UNSAFE',
    'Codex auth file permissions or file type are unsafe.',
    cause === undefined ? {} : { cause }
  );
}

function invalidFile(): AgentError {
  return new AgentError('MAR_AGENT_CREDENTIAL_FILE_INVALID', 'Codex auth file is invalid.');
}
