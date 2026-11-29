import type { CUSTOM_THEME_TOKENS } from './custom-theme.js';

export const THEME_TOKEN_GROUPS = [
  'surfaces',
  'borders',
  'text',
  'conversation',
  'interaction',
  'controls',
  'status',
  'terminal',
  'overlays'
] as const;
export const THEME_TOKEN_HELP = {
  '--mar-table-header-bg': { group: 'surfaces', description: 'table-header-bg' },
  '--mar-table-row-hover-bg': { group: 'surfaces', description: 'table-row-hover-bg' },
  '--mar-control-link-text': { group: 'controls', description: 'control-link-text' },
  '--mar-control-link-hover': { group: 'controls', description: 'control-link-hover' },
  '--mar-link-text': { group: 'text', description: 'link-text' },
  '--mar-link-hover': { group: 'text', description: 'link-hover' },

  '--mar-bg-page': { group: 'surfaces', description: 'bg-page' },
  '--mar-bg-panel': { group: 'surfaces', description: 'bg-panel' },
  '--mar-bg-chrome': { group: 'surfaces', description: 'bg-chrome' },
  '--mar-bg-subtle': { group: 'surfaces', description: 'bg-subtle' },
  '--mar-bg-tab-inactive': { group: 'surfaces', description: 'bg-tab-inactive' },
  '--mar-fill-subtle': { group: 'surfaces', description: 'fill-subtle' },
  '--mar-fill-muted': { group: 'surfaces', description: 'fill-muted' },
  '--mar-fill-row-hover': { group: 'surfaces', description: 'fill-row-hover' },
  '--mar-fill-selection': { group: 'surfaces', description: 'fill-selection' },
  '--mar-fill-soft': { group: 'surfaces', description: 'fill-soft' },
  '--mar-border-default': { group: 'borders', description: 'border-default' },
  '--mar-border-subtle': { group: 'borders', description: 'border-subtle' },
  '--mar-border-medium': { group: 'borders', description: 'border-medium' },
  '--mar-border-strong': { group: 'borders', description: 'border-strong' },
  '--mar-text-primary': { group: 'text', description: 'text-primary' },
  '--mar-text-secondary': { group: 'text', description: 'text-secondary' },
  '--mar-text-muted': { group: 'text', description: 'text-muted' },
  '--mar-text-disabled': { group: 'text', description: 'text-disabled' },
  '--mar-conversation-canvas': { group: 'conversation', description: 'conversation-canvas' },
  '--mar-conversation-surface': { group: 'conversation', description: 'conversation-surface' },
  '--mar-conversation-process': { group: 'conversation', description: 'conversation-process' },
  '--mar-conversation-border': { group: 'conversation', description: 'conversation-border' },
  '--mar-conversation-process-border': {
    group: 'conversation',
    description: 'conversation-process-border'
  },
  '--mar-conversation-code': { group: 'conversation', description: 'conversation-code' },
  '--mar-conversation-activity-fg': {
    group: 'conversation',
    description: 'conversation-activity-fg'
  },
  '--mar-conversation-activity-fill': {
    group: 'conversation',
    description: 'conversation-activity-fill'
  },
  '--mar-scrollbar-thumb': { group: 'borders', description: 'scrollbar-thumb' },
  '--mar-control-primary-bg': { group: 'controls', description: 'control-primary-bg' },
  '--mar-control-primary-fg': { group: 'controls', description: 'control-primary-fg' },
  '--mar-control-primary-hover': { group: 'controls', description: 'control-primary-hover' },
  '--mar-control-primary-active': { group: 'controls', description: 'control-primary-active' },
  '--mar-button-primary-bg': { group: 'controls', description: 'button-primary-bg' },
  '--mar-button-primary-fg': { group: 'controls', description: 'button-primary-fg' },
  '--mar-button-primary-hover': { group: 'controls', description: 'button-primary-hover' },
  '--mar-button-primary-active': { group: 'controls', description: 'button-primary-active' },
  '--mar-button-primary-border': { group: 'controls', description: 'button-primary-border' },
  '--mar-control-focus': { group: 'controls', description: 'control-focus' },
  '--mar-control-color-success': { group: 'controls', description: 'control-color-success' },
  '--mar-control-color-warning': { group: 'controls', description: 'control-color-warning' },
  '--mar-control-color-danger': { group: 'controls', description: 'control-color-danger' },
  '--mar-control-bg-color-overlay': { group: 'controls', description: 'control-bg-color-overlay' },
  '--mar-color-success-text': { group: 'status', description: 'color-success-text' },
  '--mar-color-success-bg': { group: 'status', description: 'color-success-bg' },
  '--mar-color-warning-text': { group: 'status', description: 'color-warning-text' },
  '--mar-color-warning-accent': { group: 'status', description: 'color-warning-accent' },
  '--mar-color-warning-bg': { group: 'status', description: 'color-warning-bg' },
  '--mar-color-danger-text': { group: 'status', description: 'color-danger-text' },
  '--mar-color-danger-bg': { group: 'status', description: 'color-danger-bg' },
  '--mar-color-accent': { group: 'interaction', description: 'color-accent' },
  '--mar-color-accent-bg': { group: 'interaction', description: 'color-accent-bg' },
  '--mar-color-git-graph-main': { group: 'status', description: 'color-git-graph-main' },
  '--mar-color-diff-add-text': { group: 'status', description: 'color-diff-add-text' },
  '--mar-color-diff-del-text': { group: 'status', description: 'color-diff-del-text' },
  '--mar-terminal-background': { group: 'terminal', description: 'terminal-background' },
  '--mar-terminal-foreground': { group: 'terminal', description: 'terminal-foreground' },
  '--mar-terminal-cursor': { group: 'terminal', description: 'terminal-cursor' },
  '--mar-terminal-cursor-accent': { group: 'terminal', description: 'terminal-cursor-accent' },
  '--mar-terminal-selection-background': {
    group: 'terminal',
    description: 'terminal-selection-background'
  },
  '--mar-terminal-selection-inactive-background': {
    group: 'terminal',
    description: 'terminal-selection-inactive-background'
  },
  '--mar-terminal-ansi-black': { group: 'terminal', description: 'terminal-ansi-black' },
  '--mar-terminal-ansi-red': { group: 'terminal', description: 'terminal-ansi-red' },
  '--mar-terminal-ansi-green': { group: 'terminal', description: 'terminal-ansi-green' },
  '--mar-terminal-ansi-yellow': { group: 'terminal', description: 'terminal-ansi-yellow' },
  '--mar-terminal-ansi-blue': { group: 'terminal', description: 'terminal-ansi-blue' },
  '--mar-terminal-ansi-magenta': { group: 'terminal', description: 'terminal-ansi-magenta' },
  '--mar-terminal-ansi-cyan': { group: 'terminal', description: 'terminal-ansi-cyan' },
  '--mar-terminal-ansi-white': { group: 'terminal', description: 'terminal-ansi-white' },
  '--mar-terminal-ansi-bright-black': {
    group: 'terminal',
    description: 'terminal-ansi-bright-black'
  },
  '--mar-terminal-ansi-bright-red': { group: 'terminal', description: 'terminal-ansi-bright-red' },
  '--mar-terminal-ansi-bright-green': {
    group: 'terminal',
    description: 'terminal-ansi-bright-green'
  },
  '--mar-terminal-ansi-bright-yellow': {
    group: 'terminal',
    description: 'terminal-ansi-bright-yellow'
  },
  '--mar-terminal-ansi-bright-blue': {
    group: 'terminal',
    description: 'terminal-ansi-bright-blue'
  },
  '--mar-terminal-ansi-bright-magenta': {
    group: 'terminal',
    description: 'terminal-ansi-bright-magenta'
  },
  '--mar-terminal-ansi-bright-cyan': {
    group: 'terminal',
    description: 'terminal-ansi-bright-cyan'
  },
  '--mar-terminal-ansi-bright-white': {
    group: 'terminal',
    description: 'terminal-ansi-bright-white'
  },
  '--mar-shadow-soft': { group: 'overlays', description: 'shadow-soft' },
  '--mar-shadow-medium': { group: 'overlays', description: 'shadow-medium' },
  '--mar-overlay-scrim': { group: 'overlays', description: 'overlay-scrim' },
  '--mar-overlay-border': { group: 'overlays', description: 'overlay-border' }
} as const satisfies Record<
  (typeof CUSTOM_THEME_TOKENS)[number],
  { group: (typeof THEME_TOKEN_GROUPS)[number]; description: string }
>;
