import { parse, View } from 'vega';
import { expressionInterpreter } from 'vega-interpreter';
import { compile, type TopLevelSpec } from 'vega-lite';

interface ChartInput {
  spec: TopLevelSpec;
  foreground: string;
  muted: string;
  border: string;
  scheme: 'light' | 'dark';
  width: number;
}

// The frame has an opaque origin and a deny-all resource policy. Keep all interaction local.
window.addEventListener('message', receiveChart);
function receiveChart(event: MessageEvent<ChartInput>): void {
  if (event.source !== window.parent || event.ports.length !== 1) return;
  window.removeEventListener('message', receiveChart);
  void showChart(event.data, event.ports[0]!);
}

async function showChart(input: ChartInput, port: MessagePort): Promise<void> {
  let view: View | undefined;
  try {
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
      '.vega-bindings { display:flex; flex-wrap:wrap; gap:.4rem .9rem; font: .875rem system-ui; padding: .4rem; max-width: min(100%, 90vw); } .vega-bind label { display:inline-flex; flex-wrap:wrap; gap:.35rem; align-items:center; } .vega-bind input[type=range] { max-width: 46vw; }';
    document.head.append(controlStyles);
    const container = document.createElement('div');
    container.style.inlineSize = 'max-content';
    document.body.append(container, tooltip);
    const config = {
      view: {
        continuousWidth: Math.max(120, Math.min(input.width - 68, 560)),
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
    const spec = compile(input.spec, { config }).spec;
    const blocked = async () => {
      throw new Error('Chart resources are disabled');
    };
    view = new View(parse(spec, undefined, { ast: true }), {
      container,
      background: 'transparent',
      renderer: 'svg',
      expr: expressionInterpreter,
      loader: { load: blocked, sanitize: blocked, http: blocked, file: blocked },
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
    function reportSize(): void {
      port.postMessage({ width: container.offsetWidth, height: container.offsetHeight });
    }
    reportSize();
    const sizeObserver = new ResizeObserver(reportSize);
    sizeObserver.observe(container);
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
