import { stageChatHelp } from './stage-chat-help.mjs';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = resolve(root, 'mar-node/dist');
const vnc = resolve(dist, 'browser-vnc');
const navigation = resolve(dist, 'code-navigation');
const cli = resolve(dist, 'marctl');

// The same isolated browser asset runs in standalone Web and Hosted previews.
const bridge = 'packages/web-core/src/view/workspace/html-frame-bridge.js';
await cp(resolve(root, bridge), resolve(dist, 'service/html-frame-bridge.js'));

await cp(
  resolve(root, 'mar-node/src/terminal-pty-host.mjs'),
  resolve(dist, 'terminal-pty-host.mjs')
);
await cp(
  resolve(root, 'mar-node/src/terminal-pty-tree.mjs'),
  resolve(dist, 'terminal-pty-tree.mjs')
);

await mkdir(navigation, { recursive: true });
await cp(resolve(root, 'packages/browser-vnc/dist'), vnc, {
  recursive: true,
  filter: (path) => !path.endsWith('.d.ts')
});
await cp(resolve(root, 'packages/code-navigation/dist'), navigation, {
  recursive: true,
  filter: (path) => !path.endsWith('.d.ts')
});
// The private CLI is embedded in Node; installed commands never resolve a registry copy.
await cp(resolve(root, 'packages/marctl/src'), resolve(cli, 'src'), {
  recursive: true,
  filter: (path) => !path.endsWith('.d.mts')
});
await cp(resolve(root, 'packages/marctl/bin'), resolve(cli, 'bin'), { recursive: true });
const nodePackage = JSON.parse(await readFile(resolve(root, 'mar-node/package.json'), 'utf8'));
// Mini App development remains usable independently of the optional Chat guide.
const helpRoot = resolve(root, 'docs/help/en-US/workbench');
for (const entry of [
  'mini-app-development.md',
  ...['ui', 'extension', 'theme', 'workbench', 'api'].map((name) => `mini-apps/${name}.md`)
])
  await cp(resolve(helpRoot, entry), resolve(dist, 'mini-app-help', entry));
await stageChatHelp(resolve(root, 'docs/help'), resolve(dist, 'mar-help'), nodePackage.version);
await writeFile(
  resolve(cli, 'package.json'),
  `${JSON.stringify({ type: 'module', version: nodePackage.version })}\n`
);

async function rewrite(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (path !== vnc && path !== navigation && path !== cli) await rewrite(path);
      continue;
    }
    if (!entry.name.endsWith('.js')) continue;
    const source = await readFile(path, 'utf8');
    const staged = source.replace('../../../' + bridge, './html-frame-bridge.js');
    const output = staged.replace(
      /@myagentroam\/(browser-vnc|code-navigation(?:\/symbol-navigation)?|marctl\/(?:bin\/(?:marctl|marnodes|marssh|marscp)\.mjs|src\/(?:collaboration\.md|node-relay\.mjs|terminal-relay-sender\.mjs|tcp-forward-socket\.mjs|scp-worker-close\.mjs|scp-worker\.cjs)))(?=['"])/gu,
      (_, target) => {
        const destination = target.startsWith('code-navigation')
          ? resolve(
              navigation,
              target.endsWith('/symbol-navigation') ? 'symbol-navigation.js' : 'index.js'
            )
          : target === 'browser-vnc'
            ? resolve(vnc, 'index.js')
            : resolve(dist, target);
        const pathFromFile = relative(dirname(path), destination).split(sep).join('/');
        return pathFromFile.startsWith('.') ? pathFromFile : `./${pathFromFile}`;
      }
    );
    if (/@myagentroam\/(?:browser-vnc|code-navigation|marctl)(?:\/|['"])/u.test(output))
      throw new Error(`Unstaged internal dependency in ${path}`);
    if (source !== output) await writeFile(path, output);
  }
}
await rewrite(dist);
await import('./build-marctl.mjs');
