import enUS from './en-US.js';
import zhCN from './zh-CN.js';

const labels = { 'en-US': enUS, 'zh-CN': zhCN } satisfies Record<string, typeof enUS>;

export function codeEditorSearchLabels(locale: keyof typeof labels = 'en-US') {
  return labels[locale] ?? enUS;
}
