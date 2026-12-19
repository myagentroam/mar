// These roles belong to reply flowcharts, not Markdown files or Mermaid's global configuration.
const roles = Object.entries({
  accent: ['--mar-color-accent', '--mar-color-accent-bg'],
  success: ['--mar-color-success-text', '--mar-color-success-bg'],
  warning: ['--mar-color-warning-text', '--mar-color-warning-bg'],
  danger: ['--mar-color-danger-text', '--mar-color-danger-bg'],
  muted: ['--mar-text-secondary', '--mar-bg-subtle']
} as const);

// Only opaque sRGB solids have an unambiguous background. Skip gradients and composited fills.
function luminance(element: SVGElement): number | undefined {
  const style = getComputedStyle(element);
  if (style.fillOpacity !== '1' || style.opacity !== '1' || style.filter !== 'none') return;
  const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(style.fill);
  if (!rgb) return;
  const linear = (channel: string) => {
    const c = Number(channel) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(rgb[1]!) + 0.7152 * linear(rgb[2]!) + 0.0722 * linear(rgb[3]!);
}

// Several replies can insert SVGs in the same patch. Read their final cascade
// together before paint, rather than forcing style resolution per diagram.
let pendingLabels: [SVGElement, SVGTextElement][] = [];

/** Apply reply roles without modifying the diagram source or file previews. */
export function applyReplyDiagramColors(holder: HTMLElement): void {
  const nodes = holder.querySelectorAll<SVGGElement>(
    'svg[aria-roledescription^="flowchart"] g.node'
  );
  for (const node of nodes) {
    const shapes = node.querySelectorAll<SVGElement>(
      ':scope > :is(rect, circle, ellipse, polygon, path)'
    );
    const texts = node.querySelectorAll<SVGTextElement>('text');
    if (shapes.length !== 1 || !texts.length) continue;
    const shape = shapes[0]!;
    const role = roles.find(([key]) => node.classList.contains(key));
    // Existing diagrams may use the same class names with explicit author styles.
    if (role && shape.getAttribute('fill')?.startsWith('var(') && !shape.style.fill) {
      const [fg, bg] = role[1];
      shape.style.fill = `var(${bg}, var(--mar-bg-panel, Canvas))`;
      const ink = `var(${fg}, var(--mar-text-primary, CanvasText))`;
      for (const text of texts)
        if (!text.hasAttribute('fill') && !text.style.fill) text.style.fill = ink;
      if (shape.getAttribute('stroke')?.startsWith('var(') && !shape.style.stroke)
        shape.style.stroke = ink;
    }
    if (!pendingLabels.length) queueMicrotask(resolveLabelContrast);
    for (const text of texts) pendingLabels.push([shape, text]);
  }
}

function resolveLabelContrast(): void {
  const pairs = pendingLabels;
  pendingLabels = [];
  const corrections = new Map<SVGElement, string>();
  for (const [shape, text] of pairs) {
    if (!shape.isConnected || !text.isConnected) continue;
    const group = getComputedStyle(shape.parentElement!);
    if (group.opacity !== '1' || group.filter !== 'none') continue;
    const bg = luminance(shape);
    if (bg === undefined) continue;
    // Mermaid classDef can set fill directly on nested spans, bypassing the text's fill.
    for (const label of [text, ...text.querySelectorAll('tspan')]) {
      const fg = luminance(label);
      if (fg === undefined || (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05) >= 4.5)
        continue;
      corrections.set(label, (bg + 0.05) / 0.05 >= 1.05 / (bg + 0.05) ? 'black' : 'white');
    }
  }
  for (const [text, color] of corrections) text.style.setProperty('fill', color, 'important');
}
