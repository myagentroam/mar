import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  BROWSER_CONTROL_MAX_BYTES,
  isBrowserWorkspacePreview,
  type BrowserPageMode,
  type BrowserTabSnapshot,
  type BrowserUpload,
  type BrowserUploadStream
} from '@myagentroam/protocol';
import type { NodeStream } from '@myagentroam/protocol/node-stream';
import type { BrowserContext, CDPSession, Frame, Page, Request } from 'playwright';
import type { BrowserAudio } from './browser-audio.js';
import { BrowserDownloads } from './browser-downloads.js';
import { BrowserDialogs } from './browser-dialogs.js';
import { BrowserFileChooser } from './browser-file-chooser.js';
import { BrowserProfileMode, mobileViewport } from './browser-mode.js';
import { BrowserPageView } from './browser-page-view.js';
import { BROWSER_VIEWPORT, type BrowserSize } from './browser-capture-config.js';

type Tab = {
  id: string;
  page: Page;
  targetId?: string;
  view: BrowserPageView;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  navigation: Request | undefined;
  // A document without a witnessed GET (including restored history) is never auto-reloaded.
  reloadable: boolean;
  errorUrl: string;
  revision: number;
  restoreOnClose?: string;
};

const ERROR_PAGE = 'chrome-error://chromewebdata/';
// The attachment adds its envelope and optional subscription flags and counters.
const TAB_SNAPSHOT_BYTES = BROWSER_CONTROL_MAX_BYTES - 512;

function restorableAddress(value: string): string | undefined {
  const url = URL.parse(value);
  if (
    url &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username &&
    !url.password &&
    !isBrowserWorkspacePreview(url.href)
  )
    return url.href;
}

/** Owns tab identities and active selection for one owned browsing context.
 * Playwright remains the source of URLs, history and popup behavior; the
 * session owns context shutdown and the attachment owns calls and snapshots.
 * A live context whose last page closes gets a single replacement blank tab.
 */
export class BrowserTabs {
  private readonly tabs = new Map<string, Tab>();
  // Remote contexts can publish page closure before their own close event.
  private closing = false;
  beginClose() {
    this.closing = true;
  }
  private readonly closedAddresses: string[] = [];
  private activeId: string | undefined;
  private viewVersion = 1;
  private agentActivity: ReturnType<typeof setTimeout> | undefined;

  get agentActive(): boolean {
    return this.agentActivity !== undefined;
  }

  markAgentActivity(): void {
    const previous = this.agentActivity;
    if (previous) {
      previous.refresh();
      return;
    }
    this.agentActivity = setTimeout(() => {
      this.agentActivity = undefined;
      this.events.emit('changed');
    }, 3_000);
    this.agentActivity.unref();
    this.events.emit('changed');
  }

  agentTabs() {
    const pages = this.context.pages();
    const { activeId, tabs } = this.snapshot();
    return {
      activeTabId: activeId ?? null,
      tabs: tabs.map(({ id, title, url }) => ({
        id,
        title,
        url,
        pageIndex: pages.indexOf(this.get(id).page),
        pageMode: this.modes.mode
      }))
    };
  }
  private navigationVersion = 1;
  private size: BrowserSize = BROWSER_VIEWPORT;
  private readonly events = new EventEmitter<{ changed: [] }>();
  private replacing: Promise<void> | undefined;
  private readonly endpoints = new Map<object, BrowserSize | undefined>();
  private pendingInput: Promise<void> = Promise.resolve();
  private dialogUpdate: Promise<void> = Promise.resolve();
  private presenting = false;
  private readonly dialogs: BrowserDialogs;
  private readonly downloads: BrowserDownloads;
  private readonly files: BrowserFileChooser;
  private readonly modes: BrowserProfileMode;

  constructor(
    private readonly context: BrowserContext,
    private readonly options: {
      bookmarks?: import('./browser-bookmarks.js').BrowserBookmarks;
      modes?: BrowserProfileMode;
      limit: number;
      failed: (error: unknown) => void;
      directory?: string | undefined;
      remoteDownloads?: string | undefined;
      downloads?: { session: CDPSession; directory: string } | undefined;
      onDownloadBytesReceived?: () => void;
      workspacePath?: () => string | undefined;
      workspaceFilesChanged?: () => void;
      audio?: BrowserAudio | undefined;
      favicon?: ((url: string) => Promise<string | undefined>) | undefined;
    }
  ) {
    this.modes = options.modes ?? new BrowserProfileMode();
    context.once('close', () => {
      clearTimeout(this.agentActivity);
      this.agentActivity = undefined;
    });
    this.dialogs = new BrowserDialogs(context, () => this.events.emit('changed'), options.failed);
    this.files = new BrowserFileChooser(
      () => this.events.emit('changed'),
      options.failed,
      options.directory
    );
    this.downloads = new BrowserDownloads(
      () => this.events.emit('changed'),
      options.failed,
      options.onDownloadBytesReceived
    );
    if (options.downloads)
      this.downloads.observe(options.downloads.session, options.downloads.directory);
    context.once('close', () => this.downloads.dispose());
    for (const page of context.pages()) this.add(page, false);
    context.on('page', (page) => this.add(page, true));
  }

  get bookmarks() {
    return this.options.bookmarks;
  }

  addBookmark(version: number, url: string) {
    const snapshot = this.snapshot();
    const tab = snapshot.tabs.find((entry) => entry.id === snapshot.activeId);
    if (!tab || snapshot.viewVersion !== version || tab.url !== url || !this.bookmarks)
      throw new Error('BROWSER_BOOKMARK_FAILED');
    this.bookmarks.add(url, tab.title);
  }

  get activeView(): BrowserPageView | undefined {
    return this.activeId ? this.tabs.get(this.activeId)?.view : undefined;
  }

  get viewport(): Readonly<BrowserSize> {
    return this.activeView?.mobileMode ? mobileViewport : this.size;
  }

  canPickElement(tabId: string): boolean {
    // Admission uses live tab/modal state, not the serialized tab snapshot.
    return this.activeId === tabId && !this.dialogs.snapshot() && !this.files.snapshot();
  }

  navigationView(version: number): BrowserPageView | undefined {
    // Geometry-only versions share the same toolbar target.
    if (version >= this.navigationVersion && version <= this.viewVersion) return this.activeView;
  }

  resize(size: BrowserSize): void {
    if (size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    if (this.activeView?.mobileMode) return;
    this.viewVersion++;
    this.changed(false);
  }

  async navigateWithViewport(
    page: BrowserPageView,
    navigate: () => Promise<void>,
    isCurrent?: () => boolean
  ): Promise<void> {
    // Capture applies geometry independently. The owner may change it again while we wait.
    while (isCurrent?.() !== false) {
      const size = this.viewport;
      try {
        await page.resize(size);
      } catch (error) {
        if (isCurrent?.() === false) return;
        throw error;
      }
      if (size !== this.viewport) continue;
      if (isCurrent?.() !== false) return navigate();
      return;
    }
  }

  async stopLoading(version: number): Promise<void> {
    const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
    if (!tab || !this.navigationView(version)) return;
    const request = tab.navigation;
    await tab.view.stopLoading();
    // Chromium need not emit Playwright load/requestfailed after stopping a committed response.
    if (request && tab.navigation === request) {
      tab.navigation = undefined;
      this.changed(false);
    }
  }

  snapshot(): BrowserTabSnapshot {
    const dialog = this.dialogs.snapshot();
    const fileChooser = this.files.snapshot();
    const snapshot: BrowserTabSnapshot = {
      activeId: this.activeId,
      viewVersion: this.viewVersion,
      downloadVersion: this.downloads.version,
      tabs: [...this.tabs.values()].map(({ id, title, navigation, canGoBack, canGoForward }) => ({
        id,
        url: '',
        title,
        loading: navigation !== undefined,
        canGoBack,
        canGoForward
      })),
      ...(dialog ? { dialog } : {}),
      ...(fileChooser ? { fileChooser } : {})
    };
    let remaining = TAB_SNAPSHOT_BYTES - Buffer.byteLength(JSON.stringify(snapshot));
    const active = snapshot.tabs.find(({ id }) => id === this.activeId);
    const ordered = active
      ? [active, ...snapshot.tabs.filter((tab) => tab !== active)]
      : snapshot.tabs;
    for (const tab of ordered) {
      const { page, errorUrl } = this.get(tab.id);
      const committed = page.url();
      const url = committed === ERROR_PAGE ? errorUrl : committed;
      if (url.length > 8192) continue;
      const bytes = Buffer.byteLength(JSON.stringify(url)) - 2; // Replace the empty string.
      if (bytes > remaining) continue;
      tab.url = url;
      remaining -= bytes;
    }
    return snapshot;
  }

  observe(changed: () => void): () => void {
    this.events.on('changed', changed);
    return () => this.events.off('changed', changed);
  }

  observeAudio(receive: (tabId: string, data: Uint8Array<ArrayBuffer>) => void) {
    return this.options.audio?.subscribe((target, data) => {
      for (const tab of this.tabs.values())
        if (tab.targetId === target) {
          receive(tab.id, data);
          return;
        }
    });
  }

  favicon(url: string): Promise<string | undefined> | undefined {
    return this.options.favicon?.(url);
  }

  attach(endpoint: object): Promise<void> {
    this.endpoints.set(endpoint, undefined);
    return this.endpoints.size === 1 ? this.presentDialogs(true) : this.dialogUpdate;
  }

  detach(endpoint: object): Promise<void> {
    const wasFirst = this.endpoints.keys().next().value === endpoint;
    if (!this.endpoints.delete(endpoint)) return this.dialogUpdate;
    if (!this.endpoints.size) return this.presentDialogs(false);
    if (wasFirst) {
      const size = this.endpoints.values().next().value;
      if (size) this.resize(size);
    }
    return this.dialogUpdate;
  }

  resizeFor(endpoint: object, size: BrowserSize): void {
    if (!this.endpoints.has(endpoint)) return;
    this.endpoints.set(endpoint, size);
    if (this.endpoints.keys().next().value === endpoint) this.resize(size);
  }

  orderInput(action: () => Promise<void>): Promise<void> {
    const operation = this.pendingInput.then(action);
    this.pendingInput = operation.catch(() => undefined);
    return operation;
  }

  private presentDialogs(enabled: boolean): Promise<void> {
    this.presenting = enabled;
    const page = enabled && this.activeId ? this.tabs.get(this.activeId)?.page : undefined;
    // Invalidate the old chooser now; an upload finish can arrive before queued dialog work.
    const operation = Promise.all([
      this.files.show(page),
      this.dialogUpdate.then(() => this.dialogs.show(page))
    ]).then(() => undefined);
    this.dialogUpdate = operation.catch(() => undefined);
    return operation;
  }

  upload(request: BrowserUpload): Promise<void> {
    return this.files.receive(request);
  }

  uploadStream(
    request: BrowserUploadStream,
    stream: NodeStream,
    signal: AbortSignal
  ): Promise<void> {
    return this.files.receiveStream(request, stream, signal);
  }

  async download(command: Parameters<BrowserDownloads['execute']>[0]): Promise<unknown> {
    const result = await this.downloads.execute(command, this.options.workspacePath);
    if (command.action === 'workspace') this.options.workspaceFilesChanged?.();
    return result;
  }

  readDownloadStream(id: string, size: number, signal: AbortSignal) {
    return this.downloads.readStream(id, size, signal);
  }

  get activeDownloadCount(): number {
    return this.downloads.activeCount;
  }

  get startedDownloadCount(): number {
    return this.downloads.startedCount;
  }

  cancelDownloads(): Promise<void> {
    return this.downloads.cancelActive();
  }

  respondToDialog(id: string, accept: boolean, text?: string): Promise<void> {
    return this.dialogs.respond(id, accept, text);
  }

  /** Interactive callers track the commit separately; otherwise wait for the final result. */
  async open(address?: string, track?: (commit: Promise<void>) => void): Promise<void> {
    return this.openTab(
      address === undefined ? undefined : (tab) => tab.view.navigate(address),
      track
    );
  }

  private async openTab(
    navigate?: (tab: Tab) => Promise<void>,
    track?: (commit: Promise<void>) => void
  ): Promise<void> {
    if (this.replacing) await this.replacing;
    if (this.tabs.size >= this.options.limit) throw new Error('BROWSER_TAB_LIMIT');
    const previous = this.activeId;
    const page = await this.context.newPage();
    if (!navigate) return;
    const opened = [...this.tabs.values()].find((tab) => tab.page === page);
    const rollback = async (error: unknown) => {
      if (opened && previous) opened.restoreOnClose = previous;
      await page.close().catch(this.options.failed);
      throw error;
    };
    if (!opened) return rollback(new Error('BROWSER_TAB_ENDED'));
    await this.navigateWithViewport(opened.view, async () => {
      if (!track) return navigate(opened);
      const commit = navigate(opened);
      const revision = opened.view.navigationRevision;
      track(
        commit.catch((error: unknown) => {
          if (opened.view.navigationRevision !== revision || page.isClosed()) return;
          // Stop and navigation from a shared Playwright client can interrupt the
          // initial request without going through this view's load revision.
          if (error instanceof Error && error.message === 'BROWSER_NAVIGATION_ABORTED') return;
          return rollback(error);
        })
      );
    }).catch(rollback);
  }

  select(id: string): void {
    this.get(id);
    if (id === this.activeId) return;
    this.activeId = id;
    this.changed(true);
  }

  async close(id: string): Promise<void> {
    return this.orderInput(async () => {
      const tab = this.get(id);
      const address = restorableAddress(tab.page.url());
      await tab.view.close();
      if (address && tab.page.isClosed()) {
        this.closedAddresses.push(address);
        if (this.closedAddresses.length > this.options.limit) this.closedAddresses.shift();
        this.changed(false);
      }
      await this.replacing;
    });
  }

  tabControls(includeMode = false): NonNullable<BrowserTabSnapshot['tabControls']> {
    const active = this.activeId && this.tabs.get(this.activeId);
    const pageMode = includeMode && active && !active.navigation && this.modes.mode;
    return {
      ...(pageMode && { pageMode }),
      reopen: this.closedAddresses.length > 0 && this.tabs.size < this.options.limit,
      zoom: this.activeView?.zoomPercent ?? 100
    };
  }

  async reopen(): Promise<void> {
    return this.orderInput(async () => {
      if (!this.tabControls().reopen) return;
      const address = this.closedAddresses.pop();
      try {
        if (address) await this.open(address);
      } catch (error) {
        if (address) this.closedAddresses.push(address);
        throw error;
      } finally {
        this.changed(false);
      }
    });
  }

  async restore(addresses: readonly string[]): Promise<void> {
    return this.orderInput(async () => {
      const [blank] = this.tabs.values();
      if (
        this.tabs.size !== 1 ||
        !blank ||
        blank.navigation ||
        blank.canGoBack ||
        blank.page.url() !== 'about:blank'
      )
        throw new Error('BROWSER_RESTORE_NOT_BLANK');
      const urls = addresses.map(restorableAddress);
      if (!urls.every((url) => url !== undefined)) throw new Error('BROWSER_INVALID_ADDRESS');
      let incomplete = false;
      for (const [index, url] of urls.entries()) {
        try {
          if (index === 0)
            await this.navigateWithViewport(blank.view, () => blank.view.navigate(url));
          else await this.open(url);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            (error.message !== 'BROWSER_NAVIGATION_FAILED' &&
              error.message !== 'BROWSER_NAVIGATION_ABORTED')
          )
            throw error;
          incomplete = true;
        }
      }
      if (incomplete) throw new Error('BROWSER_TAB_RESTORE_INCOMPLETE');
    });
  }

  async setPageMode(
    target: number | string,
    mode: BrowserPageMode,
    track?: (commit: Promise<void>, page: BrowserPageView) => void
  ): Promise<void> {
    // Serialize device changes and dispatch, never the network wait shared with other tabs.
    let commit: Promise<void> | undefined;
    await this.orderInput(async () => {
      const tab =
        typeof target === 'string'
          ? this.get(target)
          : this.activeId && this.tabs.get(this.activeId);
      if (!tab || (typeof target === 'number' && target !== this.viewVersion) || tab.navigation)
        throw new Error('BROWSER_TAB_ENDED');
      const address = tab.page.url();
      if (this.modes.mode === mode && tab.view.mobileMode === (mode === 'mobile')) return;
      // Only the requested tab gates persistence. A closing sibling must not fail the switch.
      try {
        await this.syncMode(tab, mode);
        if (tab.page.url() !== address || tab.navigation || tab.page.isClosed())
          throw new Error('BROWSER_TAB_ENDED');
        await this.modes.set(this.context, mode);
      } catch (error) {
        if (!tab.page.isClosed()) await this.followBrowserMode(tab);
        throw error;
      }
      this.changed(false);
      await Promise.all([...this.tabs.values()].map((item) => this.followBrowserMode(item)));
      if (tab.page.isClosed() || tab.page.url() !== address || tab.navigation) return;
      if (!tab.reloadable || !/^https?:\/\//iu.test(address)) return;
      const reload = tab.view.reload();
      if (track) track(reload, tab.view);
      else commit = reload;
    });
    await commit;
  }

  private async followBrowserMode(tab: Tab) {
    if (tab.view.mobileMode === (this.modes.mode === 'mobile')) return;
    // The view records the requested mode before Chromium confirms it. On a transient
    // failure reapply only the device settings once, never the navigation.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.syncMode(tab, this.modes.mode);
        return;
      } catch (error) {
        if (tab.page.isClosed()) return;
        this.options.failed(error);
      }
    }
  }

  private async syncMode(tab: Tab, mode: BrowserPageMode) {
    const mobile = mode === 'mobile';
    const ready = tab.view.setMobileMode(mobile, mobile ? mobileViewport : this.size);
    if (this.activeId === tab.id) this.changed(true);
    await ready;
  }

  async zoom(version: number, direction: 'in' | 'out' | 'reset'): Promise<void> {
    return this.orderInput(async () => {
      const view = this.navigationView(version);
      if (!view) return;
      await view.zoom(direction);
      if (this.activeView === view) this.changed(false);
    });
  }

  private get(id: string): Tab {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error('BROWSER_TAB_ENDED');
    return tab;
  }

  private add(page: Page, notify: boolean): void {
    if (this.tabs.size >= this.options.limit) {
      void page.close().catch(this.options.failed);
      return;
    }
    const id = randomUUID();
    const tab: Tab = {
      id,
      page,
      view: new BrowserPageView(page),
      title: '',
      canGoBack: false,
      canGoForward: false,
      navigation: undefined,
      reloadable: false,
      errorUrl: '',
      revision: 0
    };
    this.tabs.set(id, tab);
    void tab.view
      .targetId()
      .then((targetId) => {
        tab.targetId = targetId;
        this.modes.registerDocument(page, targetId, () => tab.view.viewportReady);
      })
      .catch((error) => {
        if (!page.isClosed()) this.options.failed(error);
      });
    this.files.listen(page);
    if (!this.options.downloads) this.downloads.listen(page, this.options.remoteDownloads);
    this.activeId = id;
    if (this.modes.mode === 'mobile') void this.followBrowserMode(tab);
    page.on('request', (request) => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      tab.reloadable = false;
      tab.navigation = request;
      this.changed(false);
    });
    page.on('requestfailed', (request) => {
      if (tab.navigation !== request) return;
      tab.navigation = undefined;
      this.changed(false);
    });
    page.on('domcontentloaded', () => this.updatePresentation(tab));
    page.on('load', () => {
      tab.navigation = undefined;
      this.changed(false);
      this.updatePresentation(tab);
    });
    page.on('framenavigated', (frame: Frame) => {
      if (frame !== page.mainFrame()) return;
      tab.reloadable = tab.navigation?.method() === 'GET';
      tab.errorUrl = '';
      this.changed(this.activeId === id);
      this.updatePresentation(tab);
    });
    page.once('close', () => {
      this.tabs.delete(id);
      const wasActive = this.activeId === id;
      if (wasActive)
        this.activeId =
          tab.restoreOnClose && this.tabs.has(tab.restoreOnClose)
            ? tab.restoreOnClose
            : [...this.tabs.keys()].at(-1);
      if (this.tabs.size === 0 && !this.closing && !this.context.isClosed() && !this.replacing) {
        this.replacing = this.context
          .newPage()
          .then(() => undefined)
          .catch((error: unknown) => {
            if (!this.closing && !this.context.isClosed()) this.options.failed(error);
          })
          .finally(() => {
            this.replacing = undefined;
          });
      }
      this.changed(wasActive);
    });
    if (notify) this.changed(true);
    this.updatePresentation(tab);
  }

  private updatePresentation(tab: Tab): void {
    const revision = ++tab.revision;
    void Promise.all([tab.page.title(), tab.view.history()])
      .then(([title, history]) => {
        if (!history || tab.revision !== revision || this.tabs.get(tab.id) !== tab) return;
        const nextTitle = title.slice(0, 256);
        // Chromium's committed history entry retains the actual URL, including a failed redirect.
        const currentUrl = history.currentUrl ?? '';
        const errorUrl =
          tab.page.url() === ERROR_PAGE && /^https?:\/\//iu.test(currentUrl) ? currentUrl : '';
        if (
          tab.title === nextTitle &&
          tab.errorUrl === errorUrl &&
          tab.canGoBack === history.canGoBack &&
          tab.canGoForward === history.canGoForward
        )
          return;
        tab.title = nextTitle;
        tab.errorUrl = errorUrl;
        tab.canGoBack = history.canGoBack;
        tab.canGoForward = history.canGoForward;
        this.changed(false);
      })
      .catch((error: unknown) => {
        if (
          !this.context.isClosed() &&
          !tab.page.isClosed() &&
          tab.revision === revision &&
          this.tabs.get(tab.id) === tab
        )
          this.options.failed(error);
      });
  }

  private changed(viewChanged: boolean): void {
    if (viewChanged) {
      this.navigationVersion = ++this.viewVersion;
      if (this.presenting) void this.presentDialogs(true).catch(this.options.failed);
    }
    this.events.emit('changed');
  }
}
