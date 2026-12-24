import { TERMINAL_COLOR_TOKENS } from './terminal-theme.js';

export type BuiltinTheme = 'daylight' | 'dark';
export type ThemePreference = BuiltinTheme | `custom:${string}`;

export interface CustomTheme {
  readonly id: `custom:${string}`;
  readonly source: string;
}

// Registration order also drives theme export and the editor. Only fields with
// a public target participate in UI projection; terminal colors belong to xterm.
const colorTargets = {
  '--mar-bg-page': '--mar-ui-bg-page',
  '--mar-table-header-bg': '--mar-ui-table-header-bg',
  '--mar-table-row-hover-bg': '--mar-ui-table-row-hover-bg',
  '--mar-control-link-text': '--mar-ui-control-link-text',
  '--mar-control-link-hover': '--mar-ui-control-link-hover',
  '--mar-link-text': '--mar-ui-link-text-color',
  '--mar-link-hover': '--mar-ui-link-hover-text-color',
  '--mar-bg-panel': '--mar-ui-bg-panel',
  '--mar-bg-chrome': null,
  '--mar-bg-subtle': '--mar-ui-bg-subtle',
  '--mar-fill-subtle': '--mar-ui-fill-subtle',
  '--mar-fill-muted': null,
  '--mar-fill-row-hover': '--mar-ui-fill-row-hover',
  '--mar-fill-selection': '--mar-ui-fill-selection',
  '--mar-fill-soft': '--mar-ui-fill-soft',
  '--mar-border-default': '--mar-ui-border-default',
  '--mar-border-subtle': '--mar-ui-border-subtle',
  '--mar-border-medium': '--mar-ui-border-medium',
  '--mar-border-strong': '--mar-ui-border-strong',
  '--mar-text-primary': '--mar-ui-text-primary',
  '--mar-text-secondary': '--mar-ui-text-secondary',
  '--mar-text-muted': '--mar-ui-text-muted',
  '--mar-text-disabled': '--mar-ui-text-disabled',
  '--mar-conversation-canvas': null,
  '--mar-conversation-surface': null,
  '--mar-conversation-process': null,
  '--mar-conversation-border': null,
  '--mar-conversation-process-border': null,
  '--mar-conversation-code': null,
  '--mar-conversation-activity-fg': null,
  '--mar-conversation-activity-fill': null,
  '--mar-scrollbar-thumb': '--mar-ui-scrollbar-thumb',
  '--mar-control-primary-bg': '--mar-ui-control-primary-bg',
  '--mar-control-primary-fg': '--mar-ui-control-primary-fg',
  '--mar-control-primary-hover': '--mar-ui-control-primary-hover',
  '--mar-control-primary-active': '--mar-ui-control-primary-active',
  '--mar-button-primary-bg': '--mar-ui-primary-button-bg',
  '--mar-button-primary-fg': '--mar-ui-primary-button-fg',
  '--mar-button-primary-hover': '--mar-ui-primary-button-hover',
  '--mar-button-primary-active': '--mar-ui-primary-button-active',
  '--mar-button-primary-border': '--mar-ui-primary-button-border',
  '--mar-control-focus': '--mar-ui-control-focus',
  '--mar-control-color-success': '--mar-ui-control-color-success',
  '--mar-control-color-warning': '--mar-ui-control-color-warning',
  '--mar-control-color-danger': '--mar-ui-control-color-danger',
  '--mar-control-bg-color-overlay': '--mar-ui-message-surface',
  '--mar-color-success-text': '--mar-ui-color-success-text',
  '--mar-color-success-bg': '--mar-ui-color-success-bg',
  '--mar-color-warning-text': '--mar-ui-color-warning-text',
  '--mar-color-warning-accent': null,
  '--mar-color-warning-bg': '--mar-ui-color-warning-bg',
  '--mar-color-danger-text': '--mar-ui-color-danger-text',
  '--mar-color-danger-bg': '--mar-ui-color-danger-bg',
  '--mar-color-accent': '--mar-ui-color-accent',
  '--mar-color-accent-bg': null,
  '--mar-color-git-graph-main': null,
  '--mar-color-diff-add-text': null,
  '--mar-color-diff-del-text': null,
  '--mar-shadow-soft': '--mar-ui-shadow-soft',
  '--mar-shadow-medium': '--mar-ui-shadow-medium',
  '--mar-overlay-scrim': '--mar-ui-overlay-scrim',
  '--mar-overlay-border': '--mar-ui-overlay-border'
} as const satisfies Record<`--mar-${string}`, `--mar-ui-${string}` | null>;

export const CUSTOM_THEME_TOKENS = [
  ...(Object.keys(colorTargets) as (keyof typeof colorTargets)[]),
  ...TERMINAL_COLOR_TOKENS
] as const;

export const UI_THEME_COLORS = Object.entries(colorTargets).flatMap(([token, property]) =>
  property ? [{ token, property }] : []
);

function canonicalHex(value: string) {
  const hex = value.length <= 5 ? value.replace(/[a-f0-9]/gi, '$&$&') : value;
  return hex.toLowerCase().replace(/^(#[a-f0-9]{6})ff$/, '$1');
}

// Preview supplies a complete palette. The live root exposes only differences
// on public properties, so embedded documents can inherit their own CSS defaults.
export function themeStyles(colors: Record<string, string>, defaults: Record<string, string> = {}) {
  const styles = { ...colors };
  for (const { token, property } of UI_THEME_COLORS) {
    const value = colors[token];
    const base = defaults[token];
    if (value && (!base || canonicalHex(value) !== canonicalHex(base))) styles[property] = value;
  }
  return styles;
}
