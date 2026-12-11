import { loader, parse, View } from 'vega';
import { expressionInterpreter } from 'vega-interpreter';
import { compile, type TopLevelSpec } from 'vega-lite';

interface ChartInput {
  source: string;
  foreground: string;
  muted: string;
  border: string;
  scheme: 'light' | 'dark';
}

// Owns the Vega view and its native resize events inside the opaque frame, not in the workbench.
window.addEventListener('message', receiveChart);
function receiveChart(event: MessageEvent<ChartInput>): void {
  if (event.source !== window.parent || event.ports.length !== 1) return;
  window.removeEventListener('message', receiveChart);
  const port = event.ports[0]!;
  port.postMessage({ started: true });
  void showChart(event.data, port);
}

async function showChart(input: ChartInput, port: MessagePort): Promise<void> {
  let view: View | undefined;
  try {
    const inputSpec = JSON.parse(input.source) as TopLevelSpec;
    const fitWidth = 'width' in inputSpec && inputSpec.width === 'container';
    const fitHeight = 'height' in inputSpec && inputSpec.height === 'container';
    const tooltip = document.createElement('div');
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    tooltip.style.cssText =
      'position:fixed;pointer-events:none;max-width:70%;padding:4px 8px;overflow-wrap:anywhere;background:Canvas;color:CanvasText;border:1px solid currentColor;border-radius:4px;font:12px system-ui;white-space:pre-wrap';
    document.body.style.cssText = 'margin:0;font-family:system-ui';
    document.documentElement.style.colorScheme = input.scheme;
    document.body.style.color = input.foreground;
    const controlStyles = document.createElement('style');
    controlStyles.textContent =
      '.vega-bindings:not(:empty) { display:flex; flex-wrap:wrap; gap:.4rem .9rem; font: .875rem system-ui; padding: .4rem; max-width: min(100%, 90vw); } .vega-bind label { display:inline-flex; flex-wrap:wrap; gap:.35rem; align-items:center; } .vega-bind input[type=range] { max-width: 46vw; }';
    document.head.append(controlStyles);
    const layout = document.createElement('div');
    const container = document.createElement('div');
    const controls = document.createElement('div');
    controls.className = 'vega-bindings';
    // The frame sizes the plot's container; native bindings keep their own row outside the plot.
    layout.style.inlineSize = fitWidth ? '100%' : 'max-content';
    if (fitHeight) {
      Object.assign(layout.style, {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gridTemplateRows: 'minmax(0, 1fr) auto',
        blockSize: '100vh'
      });
    }
    layout.append(container, controls);
    document.body.append(layout, tooltip);
    const config = {
      background: 'transparent',
      view: {
        continuousWidth: Math.max(120, Math.min(innerWidth - 68, 560)),
        continuousHeight: 200
      },
      axis: {
        labelColor: input.muted,
        titleColor: input.foreground,
        gridColor: input.border,
        domainColor: input.border,
        tickColor: input.border
      },
      legend: { labelColor: input.muted, titleColor: input.foreground },
      title: { color: input.foreground },
      text: { color: input.foreground }
    };
    const spec = compile(inputSpec, { config }).spec;
    const requestOptions = { credentials: 'omit', referrerPolicy: 'no-referrer' } as const;
    const resources = loader({ http: requestOptions, target: '_blank' });
    let loadFailed = false;
    async function trackLoad<T>(load: Promise<T>): Promise<T> {
      try {
        return await load;
      } catch (error) {
        loadFailed = true;
        throw error;
      }
    }
    const sanitize = resources.sanitize.bind(resources);
    const images = new Map<string, Promise<string>>();
    resources.sanitize = async (uri, options) => {
      const target = await sanitize(uri, options);
      if (options.context !== 'image') return target;
      // Vega preloads images, then reuses their URL in SVG. Give both paths a local URL
      // so the SVG element never repeats the network request outside the fetch policy.
      let image = images.get(target.href);
      if (!image) {
        image = fetch(target.href, requestOptions).then(async (response) => {
          if (!response.ok) throw new Error('Chart image unavailable');
          return URL.createObjectURL(await response.blob());
        });
        // The frame owns these object URLs until its document is discarded.
        images.set(target.href, image);
      }
      return { href: await trackLoad(image) };
    };
    const load = resources.load.bind(resources);
    resources.load = (uri, options) => trackLoad(load(uri, options));
    view = new View(parse(spec, undefined, { ast: true }), {
      container,
      bind: controls,
      renderer: 'svg',
      expr: expressionInterpreter,
      loader: resources,
      tooltip: (_handler, event, _item, value: unknown) => {
        tooltip.hidden = value === null || value === undefined;
        if (tooltip.hidden) return;
        tooltip.textContent =
          value && typeof value === 'object'
            ? Object.entries(value)
                .map(([key, entry]) => `${key}: ${String(entry)}`)
                .join('\n')
            : String(value);
        const pointer = event instanceof MouseEvent ? event : undefined;
        tooltip.style.left = `${Math.max(0, Math.min((pointer?.clientX ?? 0) + 12, innerWidth - tooltip.offsetWidth - 4))}px`;
        tooltip.style.top = `${Math.max(0, Math.min((pointer?.clientY ?? 0) + 12, innerHeight - tooltip.offsetHeight - 4))}px`;
      }
    });
    await view.runAsync();
    // Vega can finish the first render after a resource request failed; keep the source instead.
    if (loadFailed) throw new Error('Chart resource unavailable');
    function reportSize(): void {
      port.postMessage({
        width: fitWidth ? null : layout.offsetWidth,
        height: fitHeight ? null : layout.offsetHeight
      });
    }
    reportSize();
    const sizeObserver = new ResizeObserver(reportSize);
    sizeObserver.observe(layout);
    window.addEventListener(
      'pagehide',
      () => {
        sizeObserver.disconnect();
        view?.finalize();
        port.close();
      },
      { once: true }
    );
  } catch {
    view?.finalize();
    port.postMessage({ failed: true });
    port.close();
  }
}
