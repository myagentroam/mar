import type { ITheme } from '@xterm/xterm';

// The theme registry and xterm adapter share one mapping. The active CSS theme owns the values.
export const TERMINAL_COLOR_FIELDS = {
  '--mar-terminal-background': 'background',
  '--mar-terminal-foreground': 'foreground',
  '--mar-terminal-cursor': 'cursor',
  '--mar-terminal-cursor-accent': 'cursorAccent',
  '--mar-terminal-selection-background': 'selectionBackground',
  '--mar-terminal-selection-inactive-background': 'selectionInactiveBackground',
  '--mar-terminal-ansi-black': 'black',
  '--mar-terminal-ansi-red': 'red',
  '--mar-terminal-ansi-green': 'green',
  '--mar-terminal-ansi-yellow': 'yellow',
  '--mar-terminal-ansi-blue': 'blue',
  '--mar-terminal-ansi-magenta': 'magenta',
  '--mar-terminal-ansi-cyan': 'cyan',
  '--mar-terminal-ansi-white': 'white',
  '--mar-terminal-ansi-bright-black': 'brightBlack',
  '--mar-terminal-ansi-bright-red': 'brightRed',
  '--mar-terminal-ansi-bright-green': 'brightGreen',
  '--mar-terminal-ansi-bright-yellow': 'brightYellow',
  '--mar-terminal-ansi-bright-blue': 'brightBlue',
  '--mar-terminal-ansi-bright-magenta': 'brightMagenta',
  '--mar-terminal-ansi-bright-cyan': 'brightCyan',
  '--mar-terminal-ansi-bright-white': 'brightWhite'
} as const satisfies Record<`--mar-terminal-${string}`, keyof ITheme>;

export const TERMINAL_COLOR_TOKENS = Object.keys(TERMINAL_COLOR_FIELDS) as Array<
  keyof typeof TERMINAL_COLOR_FIELDS
>;
