import nodePackage from '../../package.json' with { type: 'json' };
import type { HostSkillCatalog } from '@myagentroam/agent/host';
import type { ConversationWeb } from '@myagentroam/protocol';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';

const logicalPath = '/mar-help';
const root = fileURLToPath(new URL('../../dist/mar-help/', import.meta.url));

/** One language root for SDK reads, process mounts and Skill discovery. Never mount its parent. */
export async function conversationHelp(locale: ConversationWeb['locale'] = 'en-US') {
  const physicalPath = join(root, locale);
  try {
    await Promise.all(
      ['SKILL.md', 'references', 'pages.tsv', 'sections.tsv'].map((file) =>
        access(join(physicalPath, file))
      )
    );
  } catch {
    return undefined;
  }
  return { physicalPath, logicalPath, writable: false };
}

export function helpCatalog(directory: string): HostSkillCatalog {
  // The SDK revokes already loaded guidance on source changes, not revision changes.
  const edition = nodePackage.version + ':' + basename(directory);
  return {
    source: 'MAR Help ' + edition,
    revision: edition,
    files: [
      {
        name: 'mar-help',
        path: join(directory, 'SKILL.md'),
        boundary: directory,
        displayPath: logicalPath + '/SKILL.md',
        excludeSamples: ['references'],
        requiredTools: ['run_command']
      }
    ],
    describe({ skills, skillRow }) {
      const description = skills.get('mar-help');
      if (!description) return '';
      const row = '- mar-help: ' + description;
      skillRow?.('mar-help', row);
      return row;
    }
  };
}
