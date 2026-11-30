// Adapt docx-preview and Flyfish's format-specific runtimes to a read-only MAR preview.
// Each loader owns its renderer until the component aborts; none fetches the source file.
export type OfficePreviewKind = 'document' | 'spreadsheet' | 'presentation';

interface OfficePreviewRequest {
  readonly kind: Exclude<OfficePreviewKind, 'document'>;
  readonly filename: string;
  readonly bytes: ArrayBuffer;
  readonly target: HTMLDivElement;
  readonly shadow: ShadowRoot;
  readonly signal: AbortSignal;
  readonly locale: 'en-US' | 'zh-CN';
  readonly onImageDialogChange: (close: HTMLButtonElement | undefined) => void;
  readonly ready: () => void;
  readonly fail: () => void;
}

export async function renderOfficePreview(request: OfficePreviewRequest): Promise<void> {
  if (request.kind === 'spreadsheet') await renderSpreadsheet(request);
  else await renderPresentation(request);
}

export async function renderDocumentPreview(
  bytes: ArrayBuffer,
  document: Document,
  signal: AbortSignal
) {
  const { renderAsync } = await import('docx-preview');
  signal.throwIfAborted();
  const target = document.createElement('div');
  await renderAsync(bytes, target, undefined, {
    breakPages: false,
    ignoreHeight: true,
    renderAltChunks: false,
    // Keep embedded assets local to the frame without creating object URLs to revoke.
    useBase64URL: true
  });
  signal.throwIfAborted();
  // A frame CSP blocks subresource requests, but not its own link navigations.
  makeLinksInert(target);
  document.body.replaceChildren(target);
}

function makeLinksInert(target: Element): void {
  const anchors = target.matches('a') ? [target] : target.querySelectorAll('a');
  for (const anchor of anchors) {
    anchor.removeAttribute('href');
    anchor.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
  }
}

async function renderSpreadsheet(request: OfficePreviewRequest) {
  const { bytes, target, shadow, filename, signal, locale, onImageDialogChange, ready, fail } =
    request;
  // This route accepts XLSX only. The general-purpose parser otherwise sniffs
  // plain text as a one-cell workbook, masking damaged or misnamed files.
  if (bytes.byteLength < 4 || new DataView(bytes).getUint32(0) !== 0x504b0304) {
    throw new Error('The file is not an XLSX workbook.');
  }
  const [{ renderFileViewerSpreadsheet }, { default: workerUrl }] = await Promise.all([
    import('@file-viewer/renderer-spreadsheet'),
    import('@file-viewer/renderer-spreadsheet/worker/sheet.worker.js?url&no-inline')
  ]);
  signal.throwIfAborted();
  // The upstream handler returns before worker parsing finishes. It exposes a first-paint
  // callback but reports asynchronous failures in its local status element, not by rejection.
  const failures = new MutationObserver(() => {
    if (target.querySelector('.excel-wrapper > .error:not(.hidden) [role="status"]')?.textContent) {
      fail();
    }
  });
  failures.observe(target, {
    attributes: true,
    childList: true,
    characterData: true,
    subtree: true
  });
  signal.addEventListener('abort', () => failures.disconnect(), { once: true });
  const rendered = await renderFileViewerSpreadsheet(bytes, target, 'xlsx', {
    filename,
    signal,
    options: {
      locale,
      // Keep the worksheet paper light: the renderer preserves authored cell text colors.
      theme: 'light',
      spreadsheet: { worker: true, workerUrl, requestPassword: () => null }
    },
    onProgressiveRender: ready
  });
  const dispose = () => {
    if ('unmount' in rendered) return rendered.unmount();
    if ('$destroy' in rendered) return rendered.$destroy();
    return rendered.destroy();
  };
  if (signal.aborted) await dispose();
  else {
    signal.addEventListener('abort', () => void dispose(), { once: true });
    // The vendor owns the lightbox; expose its existing close action so Back
    // can dismiss the child layer through MAR's normal mobile history owner.
    const imageDialog = target.querySelector('.excel-image-lightbox');
    const close = imageDialog?.querySelector<HTMLButtonElement>('button');
    if (imageDialog && close) {
      let previousFocus: HTMLElement | undefined;
      close.addEventListener(
        'focus',
        ({ relatedTarget }) => {
          // Upstream remembers document.activeElement, which is the shadow host
          // rather than the focused grid when a spreadsheet opens the lightbox.
          if (relatedTarget instanceof HTMLElement && target.contains(relatedTarget)) {
            previousFocus ??= relatedTarget;
          }
        },
        { signal }
      );
      // The vendor focuses its close button but does not keep Tab inside the
      // lightbox. Its only control must retain focus while the dialog is open.
      close.addEventListener(
        'keydown',
        (event) => {
          if (
            event.key === 'Tab' &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            imageDialog.getAttribute('data-open') === 'true'
          ) {
            event.preventDefault();
          }
        },
        { signal }
      );
      const observer = new MutationObserver(() => {
        const open = imageDialog.getAttribute('data-open') === 'true';
        onImageDialogChange(open ? close : undefined);
        if (open) return;
        const focus = previousFocus;
        previousFocus = undefined;
        // Do not steal focus if the user has already moved to another control.
        if (
          focus?.isConnected &&
          (shadow.activeElement === close ||
            target.ownerDocument.activeElement === target.ownerDocument.body)
        ) {
          focus.focus({ preventScroll: true });
        }
      });
      observer.observe(imageDialog, { attributes: true, attributeFilter: ['data-open'] });
      signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    }
  }
}

async function renderPresentation({
  bytes,
  target,
  shadow,
  signal,
  ready,
  fail
}: OfficePreviewRequest) {
  const [{ PptxViewer, registerPptxChartLibraryLoader }, { default: workerUrl }] =
    await Promise.all([
      import('@file-viewer/pptx'),
      import('@file-viewer/pptx/worker/pptx.worker.js?url&no-inline')
    ]);
  signal.throwIfAborted();
  // Only chart-bearing slides call this loader. The default HTML tooltip would
  // treat document labels as markup and can load external resources.
  registerPptxChartLibraryLoader(async () => {
    const [billboard, d3Format] = await Promise.all([import('billboard.js'), import('d3-format')]);
    return {
      billboard: {
        ...billboard,
        default: {
          generate: (options: Parameters<typeof billboard.default.generate>[0]) =>
            billboard.default.generate({ ...options, tooltip: { show: false } })
        }
      },
      d3Format
    };
  });
  // Flyfish sanitizes slide markup. It only calls onSlideRendered on the first
  // mount of each slide, so also neutralize hyperlinks as slides re-enter the window.
  const links = new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (node instanceof Element) makeLinksInert(node);
      }
    }
  });
  links.observe(target, { childList: true, subtree: true });
  signal.addEventListener('abort', () => links.disconnect(), { once: true });
  const worker = new Worker(workerUrl, { type: 'module' });
  const viewer = await PptxViewer.open(bytes, target, {
    styleRoot: shadow,
    workerFactory: () => worker,
    fitMode: 'contain',
    lazySlides: true,
    lazyMedia: true,
    listOptions: { windowed: true },
    onSlideSize({ width, height }) {
      if (width && height && Number.isFinite(width / height) && width / height > 0) {
        (shadow.host as HTMLElement).style.setProperty('--slide-aspect-ratio', `${width / height}`);
      }
    },
    onSlideRendered(_index, slide) {
      if (slide) {
        makeLinksInert(slide);
        ready();
      }
    },
    onError: fail
  }).catch((error: unknown) => {
    worker.terminate();
    throw error;
  });
  if (signal.aborted) viewer.destroy();
  else signal.addEventListener('abort', () => viewer.destroy(), { once: true });
}
