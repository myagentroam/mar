/** Render a Cmd launcher. Resolve interpreters at invocation, after project PATH changes. */
export function windowsCommand(file: string, interpreter: readonly string[]): string {
  const lines = ['@echo off', 'setlocal EnableExtensions DisableDelayedExpansion'];
  const offset = interpreter[0] === '/usr/bin/env' ? (interpreter[1] === '-S' ? 2 : 1) : 0;
  const name = /^(?:\/(?:usr\/(?:local\/)?)?bin\/)?(node|python3?|bash|sh)$/u.exec(
    interpreter[offset] ?? ''
  )?.[1];
  let prefix: string;
  if (name) {
    // Search PATH only, not the caller's working directory.
    if (name === 'python' || name === 'python3') {
      const other = name === 'python' ? 'python3' : 'python';
      // --version also succeeds for Python 2. Probe Python 3 in isolation, without
      // script arguments; a failing script must never cause a second invocation.
      lines.push(
        'set "PYTHON_MANAGER_AUTOMATIC_INSTALL=false"',
        'set "_MAR_INTERPRETER="',
        `for %%I in (${name}.exe ${other}.exe) do if not defined _MAR_INTERPRETER if not "%%~$PATH:I"=="" (`,
        '  "%%~$PATH:I" -I -S -c "import sys; sys.exit(sys.version_info.major != 3)" >nul 2>&1 && set "_MAR_INTERPRETER=%%~$PATH:I"',
        ')'
      );
    } else {
      lines.push(`for %%I in (${name}.exe) do set "_MAR_INTERPRETER=%%~$PATH:I"`);
    }
    lines.push(
      `if not defined _MAR_INTERPRETER (echo Connector interpreter unavailable on PATH: ${name} 1>&2 & exit /b 9009)`
    );
    prefix = ['"%_MAR_INTERPRETER%"', ...interpreter.slice(offset + 1).map(quoteCmdArgument)].join(
      ' '
    );
  } else {
    // Explicit custom paths and versioned interpreters are not interchangeable.
    prefix = interpreter.map(quoteCmdArgument).join(' ');
  }
  lines.push(`${prefix} "${file.replaceAll('%', '%%')}" %*`, '');
  return lines.join('\r\n');
}

function quoteCmdArgument(value: string): string {
  const literal = value.replaceAll('%', '%%');
  return /[\s&|<>^()]/u.test(literal) ? `"${literal.replaceAll('"', '""')}"` : literal;
}
