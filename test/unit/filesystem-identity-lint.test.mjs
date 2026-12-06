import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const cwd = fileURLToPath(new URL('../../', import.meta.url));

test('product lint rejects portable file identity lookups but allows useful stat fields', async () => {
  const lint = new ESLint({ cwd });
  const code = `
    export function use(stat) {
      const { ino: inode, ['dev']: device, [\`ino\`]: fileId } = stat;
      return [inode, device, fileId, stat.dev, stat['ino'], stat[\`dev\`], stat.size, stat.isFile()];
    }
  `;
  for (const filePath of ['mar-node/src/example.ts', 'packages/marctl/src/example.cjs']) {
    const [result] = await lint.lintText(code, { filePath });
    assert.deepEqual(
      result.messages.map(({ ruleId }) => ruleId),
      Array(6).fill('no-restricted-syntax')
    );
  }
});
