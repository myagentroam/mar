import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { NodeConfig } from '../../src/config.js';
import { ManagedComputerUseRuntime } from '../../src/computer-use-runtime.js';
import { bundledCtagsPath, repairBundledCtagsExecutable } from '../../src/ctags-binary.js';
import { CuaDriverAdapter } from '../../src/computer-use/cua-adapter.js';
import { runCtags } from '../../src/service/code-navigation/ctags-index-storage.js';
import { revealWorkspaceFileInFileManager } from '../../src/workspace/workspace-file-manager-service.js';
import { removeServiceDefinition, writeServiceDefinition } from '../../src/service.js';

const execFile = promisify(execFileCallback);
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'mar-macos-native-'));
  directories.push(path);
  return path;
}

function command(executable: string, args: string[]) {
  return execFile(executable, args, { timeout: 10_000, maxBuffer: 1024 * 1024 });
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

// Explicit opt-in: these checks start a private LaunchAgent and install the public runtime.
describe.runIf(process.platform === 'darwin' && process.env['MAR_MACOS_NATIVE_TESTS'] === '1')(
  'macOS native integrations',
  () => {
    it('loads and unloads the generated LaunchAgent with Unicode paths and its browser environment', async () => {
      const root = await directory();
      const configPath = join(root, "node 中文 & 'quotes'.json");
      const entrypoint = join(root, 'service fixture.mjs');
      const browserPath = join(root, 'browser cache & 中文');
      const ready = join(root, 'ready.json');
      const plist = join(root, 'node.plist');
      const label = `com.myagentroam.node.test-${randomUUID()}`;
      const domain = `gui/${process.getuid!()}`;
      const target = `${domain}/${label}`;
      await mkdir(browserPath);
      await writeFile(configPath, JSON.stringify({ ready }));
      await writeFile(
        entrypoint,
        [
          "import { readFileSync, writeFileSync } from 'node:fs';",
          "const configPath = process.argv[process.argv.indexOf('--config') + 1];",
          "const { ready } = JSON.parse(readFileSync(configPath, 'utf8'));",
          'writeFileSync(ready, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), browser: process.env.PLAYWRIGHT_BROWSERS_PATH }));',
          'setInterval(() => {}, 1000);'
        ].join('\n')
      );
      await writeServiceDefinition(
        plist,
        process.execPath,
        configPath,
        'darwin',
        entrypoint,
        browserPath
      );
      await command('/usr/bin/plutil', ['-lint', plist]);
      await command('/usr/bin/plutil', ['-replace', 'Label', '-string', label, plist]);
      let loaded = false;
      try {
        await command('/bin/launchctl', ['bootstrap', domain, plist]);
        loaded = true;
        await expect.poll(() => readFile(ready, 'utf8'), { timeout: 10_000 }).toBeTruthy();
        const record = JSON.parse(await readFile(ready, 'utf8')) as {
          pid: number;
          args: string[];
          browser: string;
        };
        expect(record).toMatchObject({
          args: ['supervise', '--config', configPath],
          browser: browserPath
        });
        expect(processExists(record.pid)).toBe(true);
        await command('/bin/launchctl', ['print', target]);
        await command('/bin/launchctl', ['bootout', target]);
        loaded = false;
        await expect.poll(() => processExists(record.pid), { timeout: 10_000 }).toBe(false);
        await expect(command('/bin/launchctl', ['print', target])).rejects.toThrow();
        await removeServiceDefinition(plist);
        await expect(readFile(plist)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        if (loaded) await command('/bin/launchctl', ['bootout', target]);
      }
    }, 45_000);

    it('executes the bundled native ctags binary and indexes a Unicode source path', async () => {
      const root = await directory();
      const source = 'source with spaces 中文.ts';
      await writeFile(join(root, source), 'export function macosNativeProbe() { return 42; }\n');
      const list = join(root, 'sources.list');
      const tags = join(root, 'symbols.tags');
      await writeFile(list, `${source}\n`);
      await repairBundledCtagsExecutable();
      const executable = bundledCtagsPath();
      expect((await command(executable, ['--version'])).stdout).toContain('Universal Ctags');
      await runCtags(executable, root, list, tags);
      const output = await readFile(tags, 'utf8');
      expect(output).toMatch(/^macosNativeProbe\t/mu);
      expect(output).toContain(source);
    });

    it('opens Workspace directories and selects files in Finder', async () => {
      const root = await realpath(await directory());
      const folder = join(root, 'folder with space');
      await mkdir(folder);
      await writeFile(join(folder, 'notes.txt'), 'notes');
      const finderState = async () => {
        const { stdout } = await command('/usr/bin/osascript', [
          '-e',
          `tell application "Finder"
             if (count of Finder windows) is 0 then return ""
             set folderPath to POSIX path of (target of front Finder window as alias)
           end tell
           tell application "System Events"
             tell process "Finder"
               set fileSelected to false
               repeat with uiElement in (get entire contents of window 1)
                 try
                   if selected of uiElement and name of uiElement is "notes.txt" then set fileSelected to true
                 end try
               end repeat
             end tell
           end tell
           return folderPath & linefeed & fileSelected`
        ]);
        const [currentFolder = '', fileSelected = ''] = stdout.trimEnd().split('\n');
        return { currentFolder, fileSelected: fileSelected === 'true' };
      };
      const closeFinderWindows = () =>
        command('/usr/bin/osascript', [
          '-e',
          `tell application "Finder"
             repeat with finderWindow in (get Finder windows)
               try
                 if POSIX path of (target of finderWindow as alias) starts with "${root}/" then close finderWindow
               end try
             end repeat
           end tell`
        ]);
      try {
        await revealWorkspaceFileInFileManager(root, 'folder with space');
        await expect
          .poll(async () => (await finderState()).currentFolder, { timeout: 15_000 })
          .toBe(`${folder}/`);

        await revealWorkspaceFileInFileManager(root, 'folder with space/notes.txt');
        try {
          await expect
            .poll(
              async () => {
                const state = await finderState();
                return state.currentFolder === `${folder}/` && state.fileSelected;
              },
              { timeout: 15_000 }
            )
            .toBe(true);
        } catch (error) {
          throw new Error(
            `Finder file selection mismatch: ${JSON.stringify(await finderState())}`,
            {
              cause: error
            }
          );
        }
      } finally {
        await closeFinderWindows();
      }
    }, 45_000);

    it('loads the managed Cua runtime and checks desktop permissions without injecting input', async () => {
      const root = await directory();
      const config: NodeConfig = {
        serverUrl: 'https://server.example.invalid',
        allowedRoots: [root],
        dataDirectory: join(root, 'data'),
        computerUse: { enabled: true }
      };
      const runtime = new ManagedComputerUseRuntime(() => config, join(root, 'node.json'));
      const runtimeDirectory = await runtime.ensure();
      expect(await runtime.ensure()).toBe(runtimeDirectory);
      const captures = await directory();
      const adapter = new CuaDriverAdapter({ runtimeDirectory });
      try {
        const support = await adapter.probe();
        expect(support).toMatchObject({ platform: 'macos', backend: 'CUA' });
        expect(support.runtimeVersion).toMatch(/^\d+\.\d+\.\d+$/u);
        expect(support.supportsPrimaryDisplay).toBe(support.supportsScreenshot);
        const report = await adapter.runScript({
          code: 'return { platform: cua.computer.target, screenshot: typeof mar.screenshot, save: typeof mar.save, display: typeof mar.display };',
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          createCaptureDirectory: () => Promise.resolve(captures)
        });
        expect(report.report).toMatchObject({
          ok: true,
          value: { platform: 'mac', screenshot: 'function', save: 'function', display: 'function' }
        });
        if (support.supportsScreenshot) {
          expect(report.images).toHaveLength(1);
          expect(report.report.savedImages).toHaveLength(1);
          expect(report.report.captureWarning).toBeUndefined();
        } else {
          expect(report.images).toEqual([]);
          expect(report.report.captureWarning).toBeTruthy();
        }
        console.info(
          'MACOS_DESKTOP_EVIDENCE',
          JSON.stringify({ architecture: process.arch, ...support })
        );
      } finally {
        await adapter.close();
      }
    }, 660_000);
  }
);
