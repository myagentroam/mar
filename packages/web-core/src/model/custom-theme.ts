import { TERMINAL_COLOR_TOKENS } from './terminal-theme.js';

export type BuiltinTheme = 'daylight' | 'dark';
export type ThemePreference = BuiltinTheme | `custom:${string}`;

export interface CustomTheme {
  readonly id: `custom:${string}`;
  readonly source: string;
}

// Only registered Console and terminal colors are editable.
export const CUSTOM_THEME_TOKENS = [
  '--mar-bg-page',
  '--mar-table-header-bg',
  '--mar-table-row-hover-bg',
  '--mar-control-link-text',
  '--mar-control-link-hover',
  '--mar-link-text',
  '--mar-link-hover',

  '--mar-bg-panel',
  '--mar-bg-chrome',
  '--mar-bg-subtle',
  '--mar-bg-tab-inactive',
  '--mar-fill-subtle',
  '--mar-fill-muted',
  '--mar-fill-row-hover',
  '--mar-fill-selection',
  '--mar-fill-soft',
  '--mar-border-default',
  '--mar-border-subtle',
  '--mar-border-medium',
  '--mar-border-strong',
  '--mar-text-primary',
  '--mar-text-secondary',
  '--mar-text-muted',
  '--mar-text-disabled',
  '--mar-conversation-canvas',
  '--mar-conversation-surface',
  '--mar-conversation-process',
  '--mar-conversation-border',
  '--mar-conversation-process-border',
  '--mar-conversation-code',
  '--mar-conversation-activity-fg',
  '--mar-conversation-activity-fill',
  '--mar-scrollbar-thumb',
  '--mar-control-primary-bg',
  '--mar-control-primary-fg',
  '--mar-control-primary-hover',
  '--mar-control-primary-active',
  '--mar-button-primary-bg',
  '--mar-button-primary-fg',
  '--mar-button-primary-hover',
  '--mar-button-primary-active',
  '--mar-button-primary-border',
  '--mar-control-focus',
  '--mar-control-color-success',
  '--mar-control-color-warning',
  '--mar-control-color-danger',
  '--mar-control-bg-color-overlay',
  '--mar-color-success-text',
  '--mar-color-success-bg',
  '--mar-color-warning-text',
  '--mar-color-warning-accent',
  '--mar-color-warning-bg',
  '--mar-color-danger-text',
  '--mar-color-danger-bg',
  '--mar-color-accent',
  '--mar-color-accent-bg',
  '--mar-color-git-graph-main',
  '--mar-color-diff-add-text',
  '--mar-color-diff-del-text',
  '--mar-shadow-soft',
  '--mar-shadow-medium',
  '--mar-overlay-scrim',
  '--mar-overlay-border',
  ...TERMINAL_COLOR_TOKENS
] as const;
