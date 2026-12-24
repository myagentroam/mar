import { conversationBrowserKey } from '@myagentroam/protocol';
import { BrowserTabs } from '../../src/browser/browser-tabs.js';
import { BrowserNodeService } from '../../src/browser/browser-node-service.js';
import { prepareConversationBrowser } from '../../src/hosting/conversation-browser-access.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { launchConversationBrowser } from '../../src/browser/conversation-browser.js';

it.runIf(
  process.platform === 'linux' &&
    existsSync('/usr/bin/bwrap') &&
    existsSync(chromium.executablePath())
)(
  'streams only the sounding Chat tab and stops on unsubscribe',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-chat-audio-'));
    try {
      const instance = await launchConversationBrowser(
        {
          dataDirectory: join(root, 'data'),
          temporaryRootDirectory: root,
          maxMemoryBytes: 1073741824
        },
        vi.fn()
      );
      try {
        const page = instance.context.pages()[0]!;
        let ua = '';
        await page.route('https://example.test/', (route) => {
          ua = route.request().headers()['user-agent']!;
          return route.fulfill({ contentType: 'text/html', body: '<title>Audio</title>' });
        });
        await page.goto('https://example.test/');
        expect(ua).toContain(
          ' Chrome/' + instance.context.browser()!.version().split('.')[0] + '.0.0.0 Safari/537.36'
        );
        expect(await page.evaluate(() => [navigator.userAgent, navigator.webdriver])).toEqual([
          ua,
          false
        ]);
        const tabs = new BrowserTabs(instance.context, {
          limit: 4,
          failed: vi.fn(),
          audio: instance.data.audio
        });
        const tabId = tabs.snapshot().activeId;
        expect(tabId).toBeDefined();
        const other = await instance.context.newPage();

        const received = vi.fn();
        const unsubscribe = tabs.observeAudio(received)!;
        await page.bringToFront();
        await page.mouse.click(10, 10);
        await page.evaluate(() => {
          const context = new AudioContext();
          const tone = context.createOscillator();
          tone.connect(context.destination);
          tone.start();
        });
        await expect.poll(() => received.mock.calls.length, { timeout: 6000 }).toBeGreaterThan(1);
        for (const [target, packet] of received.mock.calls) {
          expect(target).toBe(tabId);
          expect(packet).toBeInstanceOf(Uint8Array);
          expect(packet.byteLength).toBe(120);
        }
        const second = vi.fn();
        const leave = tabs.observeAudio(second)!;
        await other.bringToFront();
        unsubscribe();
        await expect.poll(() => second.mock.calls.length, { timeout: 3000 }).toBeGreaterThan(8);
        expect(second.mock.calls.every(([target]) => target === tabId)).toBe(true);
        leave();
        const resumed = vi.fn();
        const finish = tabs.observeAudio(resumed)!;
        try {
          await expect.poll(() => resumed.mock.calls.length, { timeout: 3000 }).toBeGreaterThan(1);
        } finally {
          finish();
        }
        const count = received.mock.calls.length;
        await other.close();
        await expect
          .poll(() =>
            instance.context.serviceWorkers()[0]!.evaluate(() =>
              (
                globalThis as unknown as {
                  chrome: { offscreen: { hasDocument: () => Promise<boolean> } };
                }
              ).chrome.offscreen.hasDocument()
            )
          )
          .toBe(false);
        expect(received).toHaveBeenCalledTimes(count);
      } finally {
        await instance.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  20000
);

it.runIf(
  process.platform === 'linux' &&
    existsSync('/usr/bin/bwrap') &&
    existsSync(chromium.executablePath())
)(
  'retires the Chat browser after process exit even if Playwright disconnect fails',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-chat-exit-'));
    const failed = vi.fn();
    try {
      const location = {
        dataDirectory: join(root, 'data'),
        temporaryRootDirectory: root,
        maxMemoryBytes: 1073741824
      };
      const instance = await launchConversationBrowser(location, failed);
      const error = new Error('transport already gone');
      vi.spyOn(instance.context.browser()!, 'close').mockRejectedValueOnce(error);
      await instance.close();
      expect(failed).toHaveBeenCalledWith(error);
      expect(existsSync(instance.directory)).toBe(false);
      const reopened = await launchConversationBrowser(location, failed);
      await reopened.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000
);

it.runIf(
  process.platform === 'linux' &&
    existsSync('/usr/bin/bwrap') &&
    existsSync(chromium.executablePath())
)(
  'keeps browser state within one conversation across process restarts',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-browser-chat-'));
    const failed = vi.fn();
    const open = (id: string) =>
      launchConversationBrowser(
        {
          dataDirectory: join(root, id),
          temporaryRootDirectory: root,
          maxMemoryBytes: 1073741824
        },
        failed
      );
    try {
      for (const id of ['first', 'second', 'first']) {
        const instance = await open(id);
        try {
          const context = instance.context;
          const cookies = await context.cookies();
          if (id === 'first' && !cookies.length && !existsSync(join(root, 'second')))
            await context.addCookies([
              {
                name: 'test',
                value: 'one',
                url: 'https://example.test/',
                expires: Date.now() / 1000 + 3600
              }
            ]);
          expect((await context.cookies()).length).toBe(id === 'first' ? 1 : 0);
          const page = context.pages()[0]!;
          await page.setContent('<title>Shared</title>');
          const client = await chromium.connect(instance.endpoint);
          try {
            expect(await client.contexts()[0]!.pages()[0]!.title()).toBe('Shared');
          } finally {
            await client.close();
          }
        } finally {
          await instance.close();
        }
      }
      expect(failed).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60000
);

it.runIf(
  process.platform === 'linux' &&
    existsSync('/usr/bin/bwrap') &&
    existsSync(chromium.executablePath())
)(
  'keeps isolated Chat automation independent of authorized shared tabs',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-browser-access-'));
    const lifetime = new AbortController();
    const service = new BrowserNodeService({
      root: join(root, 'browser'),
      generation: 'generation',
      requireWorkspace: () => {
        throw new Error('Unexpected Workspace access');
      },
      workspacePath: () => undefined,
      failed: vi.fn(),
      conversationLocation: async () => ({
        dataDirectory: join(root, 'data'),
        temporaryRootDirectory: root,
        maxMemoryBytes: 1073741824
      })
    });
    const allowed = vi.fn(async () => true);
    const owner = {
      capability: () => ({ apiVersion: 1 as const, nodeGeneration: 'generation', ice: false }),
      close: async () => {},
      allowed,
      execute: service.agentAction.bind(service)
    };
    const input = {
      owner,
      network: 'UNRESTRICTED' as const,
      enabled: true,
      interactive: true,
      present: vi.fn(),
      userId: 15,
      conversation: { id: 'one', templateId: 'template' },
      root: join(root, 'host'),
      sourceWorkspacePath: '/mar-browser',
      signal: lifetime.signal
    };
    try {
      const offline = await prepareConversationBrowser({ ...input, network: 'NONE' });
      expect(offline.browserUse).toBeUndefined();
      expect(offline.bundled.mounts).toEqual([]);
      const separate = await prepareConversationBrowser({ ...input, enabled: false });
      expect(separate.browserUse).toBeUndefined();
      expect(separate.bundled.commands.some((cmd) => cmd.name === 'playwright-cli')).toBe(true);
      for (const overrides of [{ interactive: false }, { owner: undefined }]) {
        expect(await prepareConversationBrowser({ ...input, ...overrides })).toEqual(separate);
      }
      const missing = await prepareConversationBrowser({
        ...input,
        sourceWorkspacePath: '/node_modules'
      });
      expect(missing.browserUse).toBeUndefined();
      expect(missing.bundled.mounts).toEqual([]);
      expect(missing.bundled.commands.some((cmd) => cmd.name === 'playwright-cli')).toBe(false);
      const { bundled, browserUse } = await prepareConversationBrowser(input);
      expect(bundled.commands).toEqual(separate.bundled.commands);
      expect(bundled.mounts).toEqual(expect.arrayContaining(separate.bundled.mounts));
      expect(browserUse).toBeDefined();
      const request = (command: object) =>
        service.execute('resource', {
          generation: 'generation',
          __requestUserId: 15,
          payload: { workspaceId: conversationBrowserKey('one', 'template'), command }
        });
      const displayed = await request({ action: 'open', preserveLogin: true });
      const describe = async () => {
        const result = await browserUse!({ action: 'describe' }, lifetime.signal);
        const description = JSON.parse(result.content);
        expect(result.data).toEqual(description);
        return description;
      };
      const resource = await describe();
      expect(displayed).toEqual({ browserId: resource.browserId });
      const workspaceDirectory = join(root, 'workspace');
      const scratchDirectory = join(root, 'scratch');
      const filesDirectory = join(root, 'files');
      const temporaryDirectory = join(root, 'tmp');
      const sandboxHomeDirectory = join(root, 'home');
      for (const directory of [
        join(workspaceDirectory, 'files'),
        join(workspaceDirectory, 'scratch'),
        scratchDirectory,
        filesDirectory,
        temporaryDirectory,
        sandboxHomeDirectory
      ])
        await mkdir(directory, { recursive: true });
      const profile = conversationSandboxProfile({
        workspaceDirectory,
        scratchDirectory,
        filesDirectory,
        temporaryDirectory,
        sandboxHomeDirectory,
        sourceWorkspacePath: input.sourceWorkspacePath,
        bundled,
        networkMode: 'UNRESTRICTED'
      });
      const child = await new BubblewrapSandboxExecutor({ profile }).spawn({
        cwd: workspaceDirectory,
        command: `
    set -e
    playwright-cli open about:blank
    playwright-cli screenshot --filename=/workspace/scratch/isolated.png
    test -s /workspace/scratch/isolated.png
    playwright-cli close
    node --input-type=commonjs <<'JS'
    (async()=>{
      const endpoint = require('node:fs').readFileSync(${JSON.stringify(resource.endpointFile)},'utf8');
      const client = await require('playwright').chromium.connect(endpoint);
      await client.contexts()[0].pages()[0].setContent('<title>Agent operated</title>');
      const isolated = await require('playwright').chromium.launch();
      try {
        const page = await isolated.newPage();
        await page.setContent('<button onclick="this.textContent=42">Click</button>');
        await page.click('button');
        require('node:assert/strict').equal(await page.textContent('button'), '42');
        await page.screenshot({path:'/workspace/scratch/sdk.png'});
      } finally { await isolated.close(); }
      require('node:assert/strict').equal(await client.contexts()[0].pages()[0].title(), 'Agent operated');
      await client.close();
    })().catch(()=>process.exit(1));
JS`,
        environment: bundled.environment,
        environmentKeys: Object.keys(bundled.environment),
        shell: '/bin/bash',
        shellLogin: false,
        detached: true
      });
      child.stdout.resume();
      child.stderr.resume();
      child.stdin.end();
      expect(await new Promise((resolve) => child.once('close', resolve))).toBe(0);
      await vi.waitFor(async () =>
        expect(JSON.stringify(await describe())).toContain('Agent operated')
      );
      expect(input.present).not.toHaveBeenCalled();
      const select = { action: 'select' as const, tabId: (await describe()).activeTabId };
      await browserUse!(select, lifetime.signal);
      await browserUse!(select, lifetime.signal);
      expect(input.present).toHaveBeenCalledTimes(2);
      allowed.mockResolvedValue(false);
      await expect(browserUse!(select, lifetime.signal)).rejects.toThrow('BROWSER_USE_DISABLED');
      expect(input.present).toHaveBeenCalledTimes(2);
      await expect(describe()).rejects.toThrow('BROWSER_USE_DISABLED');
      lifetime.abort();
      await vi.waitFor(() =>
        expect(
          existsSync(join(input.root, 'browser-access', `shared-${resource.resourceId}`))
        ).toBe(false)
      );
      expect(await request({ action: 'lookup' })).toEqual(displayed);
      await service.closeConversation('one');
      expect(await request({ action: 'lookup' })).toEqual({});
    } finally {
      lifetime.abort();
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  },
  45000
);
