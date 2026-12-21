import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { i18n } from '../../src/service/locale-preference-service.js';

const controls = [
  ['skill/SkillCenterPage', 'generated.skillCenterPage.theSkillOperationDidNotCompleteTry'],
  ['skill/McpCenterPanel', 'generated.mcpCenterPanel.selectANode'],
  ['skill/SkillDetailsDialog', 'generated.skillDetailsDialog.skillDetails'],
  ['skill/McpDetailsDialog', 'generated.mcpDetailsDialog.mCPDetails'],
  ['settings/ManagementPagination', 'common.loadFailedRetry']
] as const;

describe('public Skill and MCP configuration', () => {
  it.each(controls)('resolves fixed messages in both locales for %s', (component, required) => {
    const source = readFileSync(
      new URL(`../../src/view/${component}.vue`, import.meta.url),
      'utf8'
    );
    const keys = new Set(
      Array.from(source.matchAll(/translate\(\s*['"]([^'"]+)['"]/gu), (match) => match[1]!)
    );
    expect(keys).toContain(required);
    for (const locale of ['en-US', 'zh-CN'] as const)
      for (const key of keys) expect(i18n.global.te(key, locale), `${locale}: ${key}`).toBe(true);
  });
});
