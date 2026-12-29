import { createHash } from 'node:crypto';

// CreateProcessW counts UTF-16 code units, including the final NUL. Match the
// default libuv quoting used by the direct executor (not cmd.exe escaping).
function quotedLength(value: string): number {
  if (value && !/[ \t"]/u.test(value)) return value.length;
  let size = value.length + 2;
  let slashes = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\\') {
      slashes++;
      continue;
    }
    if (value[i] === '"') size += slashes + 1;
    slashes = 0;
  }
  return size + slashes;
}

/** Only the Windows run_command path. Keep stdin available for the managed
 * process and never retry a command after handing it to the OS. */
export function windowsPowerShellArgs(
  shell: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  privatePrefix: string
): string[] {
  const length = args.reduce((n, arg) => n + 1 + quotedLength(arg), quotedLength(shell) + 1);
  if (length <= 32767) return args;

  // Each environment value has its own size limit. Split the already wrapped
  // script without separating surrogate pairs during Node's UTF-8 conversion.
  const prefix = `${privatePrefix}SCRIPT_`;
  const script = args.at(-1)!;
  let count = 0;
  for (let start = 0; start < script.length;) {
    let end = Math.min(start + 24576, script.length);
    if (end < script.length && /[\uD800-\uDBFF]/u.test(script[end - 1]!)) end--;
    environment[prefix + count++] = script.slice(start, end);
    start = end;
  }
  // Scope loader variables to the inner block. Dot-source the reconstructed
  // command in the original shell only after all parts have been consumed.
  // Profiles run before -Command and may rewrite inherited values. Keep the
  // expected digest in argv, independent of the mutable transport.
  const digest = createHash('sha256').update(script, 'utf16le').digest('base64');
  const loader = [
    '. (& {',
    "  $ErrorActionPreference = 'Stop'",
    `  $parts = for ($i = 0; $i -lt ${count}; $i++) {`,
    `    $key = '${prefix}' + $i`,
    '    $value = [Environment]::GetEnvironmentVariable($key)',
    "    if (!$value) { throw 'Shell startup removed part of the command.' }",
    "    Remove-Item -LiteralPath ('Env:' + $key) -ErrorAction Stop",
    '    $value',
    '  }',
    "  $source = $parts -join ''",
    '  $hash = [System.Security.Cryptography.SHA256]::Create()',
    '  try {',
    '    $bytes = [Text.Encoding]::Unicode.GetBytes($source)',
    `    if ([Convert]::ToBase64String($hash.ComputeHash($bytes)) -cne '${digest}') { throw 'Shell startup changed the command.' }`,
    '  } finally { $hash.Dispose() }',
    '  [scriptblock]::Create($source)',
    '})'
  ].join('\n');
  return [...args.slice(0, -1), loader];
}
