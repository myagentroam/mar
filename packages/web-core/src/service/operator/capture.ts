import { operatorLimit, type OperatorCommand } from '@myagentroam/protocol';
import { createContext, destroyContext, domToForeignObjectSvg } from 'modern-screenshot';

type Clip = Extract<OperatorCommand, { action: 'screenshot' }>['clip'];
const maxSide = 2048;
const maxPixels = 2_000_000;

// Ancestor clipping determines visibility, not the requested crop. Preserve covering layers.
function region(clip: Clip, element?: Element) {
  const box = element?.getBoundingClientRect();
  if (box && element && getComputedStyle(element).position !== 'fixed') {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
      if (overflowX === 'visible' && overflowY === 'visible') continue;
      const bounds = parent.getBoundingClientRect();
      if (
        (overflowX !== 'visible' && (box.right <= bounds.left || box.left >= bounds.right)) ||
        (overflowY !== 'visible' && (box.bottom <= bounds.top || box.top >= bounds.bottom))
      )
        throw Error('TARGET_NOT_VISIBLE');
    }
  }
  const {
    offsetLeft: left = 0,
    offsetTop: top = 0,
    width = innerWidth,
    height = innerHeight
  } = window.visualViewport ?? {};
  const [x, y, w, h] =
    clip ?? (box ? [box.left - left, box.top - top, box.width, box.height] : [0, 0, width, height]);
  const x0 = Math.max(0, x),
    y0 = Math.max(0, y);
  const cw = Math.min(width, x + w) - x0,
    ch = Math.min(height, y + h) - y0;
  if (!(cw > 0 && ch > 0)) throw Error('TARGET_NOT_VISIBLE');
  return { x: left + x0, y: top + y0, width: cw, height: ch };
}

// Keep the viewport layout and all covering layers. Only rasterize the requested SVG window.
async function cloneViewport(signal: AbortSignal) {
  // filter enters a source element; onCloneEachNode finishes its detached copy.
  const parents: Element[] = [document.body];
  const modals: HTMLElement[] = [];
  const ctx = await createContext(document.body, {
    width: innerWidth,
    height: innerHeight,
    style: { margin: '0' },
    timeout: 1500,
    fetch: {
      requestInit: {
        mode: 'same-origin',
        redirect: 'error',
        cache: 'force-cache',
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)])
      },
      placeholderImage: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
    },
    filter(node) {
      signal.throwIfAborted();
      if (!(node instanceof Element)) return true;
      if (node.matches('iframe,video,audio,object,embed,script,link,style')) return false;
      if (node instanceof HTMLImageElement) {
        const src = node.currentSrc || node.src;
        if (
          src &&
          !src.startsWith('data:') &&
          URL.parse(src, document.baseURI)?.origin !== location.origin
        )
          return false;
      }
      parents.push(node);
      return true;
    },
    onCloneEachNode(node) {
      if (!(node instanceof Element)) return;
      const source = parents.pop()!;
      if (node instanceof HTMLTextAreaElement) node.textContent = node.value;
      if (node instanceof HTMLInputElement) {
        if (node.type === 'password') node.setAttribute('value', '•'.repeat(node.value.length));
        node.toggleAttribute('checked', node.checked);
      }
      if (node instanceof HTMLDialogElement && source.matches(':modal')) {
        const shade = document.createElement('div');
        shade.style.cssText = 'position:fixed;inset:0;z-index:2147483647';
        shade.style.backgroundColor = getComputedStyle(source, '::backdrop').backgroundColor;
        node.style.zIndex = '2147483647';
        modals.push(shade, node);
      }
      if (
        !(node instanceof HTMLElement) ||
        node instanceof HTMLTextAreaElement ||
        node instanceof HTMLInputElement ||
        !(source.scrollTop || source.scrollLeft)
      )
        return;
      // SVG serialization loses scroll offsets. Move the content in layout space,
      // not with transforms, so sticky positioning remains the browser's job.
      const content = document.createElement('div');
      content.style.display = 'flow-root';
      content.style.marginTop = `${-source.scrollTop}px`;
      content.style.marginLeft = `${-source.scrollLeft}px`;
      // Keep flex/grid children in their original formatting context.
      const layout = getComputedStyle(source);
      if (/flex|grid/.test(layout.display)) {
        for (const key of [
          'display',
          'flexFlow',
          'gridTemplateColumns',
          'gridTemplateRows',
          'gridAutoFlow',
          'gap',
          'placeItems',
          'placeContent'
        ] as const)
          content.style[key] = layout[key];
        node.style.display = layout.display.startsWith('inline') ? 'inline-block' : 'block';
      }
      // A sticky child is constrained by the full scrollable extent, not one viewport.
      const width = source.scrollLeft ? source.scrollWidth : source.clientWidth;
      const height = source.scrollTop ? source.scrollHeight : source.clientHeight;
      content.style.width = `${width - parseFloat(layout.paddingLeft) - parseFloat(layout.paddingRight)}px`;
      content.style.height = `${height - parseFloat(layout.paddingTop) - parseFloat(layout.paddingBottom)}px`;
      content.append(...node.childNodes);
      node.style.scrollbarWidth = 'none';
      node.append(content);
    },
    onCloneNode(root) {
      if (root instanceof HTMLElement) for (const modal of modals) root.append(modal);
    }
  });
  try {
    signal.throwIfAborted();
    return await domToForeignObjectSvg(ctx);
  } finally {
    destroyContext(ctx);
  }
}

async function render(rect: ReturnType<typeof region>, signal: AbortSignal) {
  const svg = await cloneViewport(signal);
  signal.throwIfAborted();
  const canvas = document.createElement('canvas');
  const image = new Image();
  const clearImage = () => image.removeAttribute('src');
  try {
    const { x, y, width, height } = rect;
    const scale = Math.min(
      1,
      maxSide / Math.max(width, height),
      Math.sqrt(maxPixels / (width * height))
    );
    canvas.width = Math.max(1, Math.floor(width * scale));
    canvas.height = Math.max(1, Math.floor(height * scale));
    const foreign = svg.querySelector(':scope > foreignObject')!;
    foreign.setAttribute('width', svg.getAttribute('width')!);
    foreign.setAttribute('height', svg.getAttribute('height')!);
    svg.setAttribute('viewBox', [x, y, width, height].join(' '));
    svg.setAttribute('width', String(canvas.width));
    svg.setAttribute('height', String(canvas.height));
    svg.setAttribute('preserveAspectRatio', 'none');
    image.src =
      'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(new XMLSerializer().serializeToString(svg));
    signal.addEventListener('abort', clearImage, { once: true });
    await image.decode();
    signal.throwIfAborted();
    const paint = canvas.getContext('2d')!;
    // Leave room in the shared reply envelope and reduce dense images without another DOM pass.
    for (;;) {
      paint.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = canvas.toDataURL('image/png').split(',')[1];
      if (png && png.length <= operatorLimit - 512) return { png };
      if (!png || Math.max(canvas.width, canvas.height) <= 512) throw Error('CAPTURE_TOO_LARGE');
      canvas.width = Math.max(1, Math.floor(canvas.width * 0.75));
      canvas.height = Math.max(1, Math.floor(canvas.height * 0.75));
    }
  } finally {
    signal.removeEventListener('abort', clearImage);
    clearImage();
    canvas.width = canvas.height = 0;
  }
}

export async function captureViewport(
  clip: Clip,
  element: Element | undefined,
  signal: AbortSignal
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  deadline.throwIfAborted();
  const rect = region(clip, element);
  const interrupted = Promise.withResolvers<never>();
  const cancel = () =>
    interrupted.reject(Error(signal.aborted ? 'CAPTURE_CANCELLED' : 'CAPTURE_TIMEOUT'));
  deadline.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([render(rect, deadline), interrupted.promise]);
  } catch (error) {
    if (deadline.aborted) throw Error(signal.aborted ? 'CAPTURE_CANCELLED' : 'CAPTURE_TIMEOUT');
    if (error instanceof Error && error.message === 'CAPTURE_TOO_LARGE') throw error;
    throw Error('CAPTURE_UNAVAILABLE');
  } finally {
    deadline.removeEventListener('abort', cancel);
  }
}
