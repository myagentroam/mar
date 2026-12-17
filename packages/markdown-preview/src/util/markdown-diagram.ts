import DOMPurify from 'dompurify';

export const mermaidCodeSelector = 'pre > code[class~="language-mermaid" i]';

type DiagramRenderer = (
  source: string,
  dark?: boolean,
  surface?: HTMLElement
) => Promise<DocumentFragment>;
let renderer: Promise<DiagramRenderer> | undefined;
let sequence = 0;

function diagramPalette(dark: boolean, surface?: HTMLElement) {
  const theme = surface ? getComputedStyle(surface) : undefined;
  // Supply concrete fallbacks for detached SVGs, including the light document preview.
  const color = (token: string, light: string, night: string) => {
    const value = theme?.getPropertyValue(token).trim();
    return value && /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)
      ? value
      : dark
        ? night
        : light;
  };
  const background = color('--mar-conversation-canvas', '#ffffff', '#161616');
  const primaryColor = color('--mar-conversation-code', '#f3f7fe', '#252525');
  const primaryBorderColor = color('--mar-border-medium', '#7185a0', '#606060');
  const primaryTextColor = color('--mar-text-primary', '#17243a', '#eaeaea');
  const secondaryColor = color('--mar-fill-muted', '#f1f6fc', '#202020');
  const tertiaryColor = color('--mar-fill-soft', '#f8fbff', '#222222');
  const secondaryTextColor = color('--mar-text-secondary', '#43536b', '#c2c2c2');
  const tertiaryBorderColor = color('--mar-border-subtle', '#d6e1ef', '#343434');
  const lineColor = color('--mar-text-muted', '#52647c', '#a0a0a0');
  // Base derives pie slices from near-identical surface colors. Use distinct series
  // with dark ink even when a label has to move inside a bar on a dark canvas.
  const series = [
    '#78b4ee',
    '#f5b568',
    '#64c7ad',
    '#e78da2',
    '#ba9cf0',
    '#bbcf6b',
    '#6fcddb',
    '#e0a274',
    '#99aafb',
    '#e9ce65',
    '#a7c5b7',
    '#d49dc9'
  ];
  const chartInk = '#152536';
  return {
    ...Object.fromEntries(series.map((fill, i) => ['pie' + (i + 1), fill])),
    pieSectionTextColor: chartInk,
    pieOpacity: 1,
    pieStrokeColor: background,
    pieOuterStrokeColor: background,
    xyChart: {
      plotColorPalette: series.join(','),
      dataLabelColor: chartInk,
      dataLabelOutsideColor: primaryTextColor
    },
    darkMode: dark,
    background,
    primaryColor,
    primaryBorderColor,
    primaryTextColor,
    nodeTextColor: primaryTextColor,
    textColor: primaryTextColor,
    taskTextColor: primaryTextColor,
    taskTextDarkColor: primaryTextColor,
    taskTextLightColor: primaryTextColor,
    taskTextOutsideColor: primaryTextColor,
    critTextColor: primaryTextColor,
    secondaryColor,
    secondaryBorderColor: tertiaryBorderColor,
    secondaryTextColor,
    tertiaryColor,
    tertiaryBorderColor,
    tertiaryTextColor: secondaryTextColor,
    lineColor,
    actorLineColor: lineColor,
    edgeLabelBackground: background,
    noteBkgColor: secondaryColor,
    noteBorderColor: primaryBorderColor,
    noteTextColor: primaryTextColor,
    sequenceNumberColor: background,
    // Gantt inherits the reply's text color, so its status bars need matching surfaces.
    activeTaskBkgColor: color('--mar-fill-selection', '#dce9ff', '#293949'),
    activeTaskBorderColor: lineColor,
    doneTaskBkgColor: secondaryColor,
    doneTaskBorderColor: tertiaryBorderColor,
    critBkgColor: color('--mar-color-danger-bg', '#fcebeb', '#332024'),
    critBorderColor: color('--mar-color-danger-text', '#b42332', '#ff8087'),
    fontSize: '14px'
  };
}

/** Shares the lazy Mermaid runtime and one non-interactive SVG policy across Markdown views. */
export function loadMarkdownDiagramRenderer(): Promise<DiagramRenderer> {
  return (renderer ??= import('mermaid').then(({ default: mermaid }) => {
    // v13 snapshots each call's config. File and reply renders need no shared theme or queue.
    return async (source, dark = false, surface) => {
      const { svg } = await mermaid.render(`mar-mermaid-${++sequence}`, source, {
        config: {
          securityLevel: 'strict',
          limits: { maxEdges: 500 },
          linkSchemes: [],
          theme: 'base',
          themeVariables: diagramPalette(dark, surface),
          xyChart: { showDataLabel: true, showDataLabelOutsideBar: true },
          flowchart: {
            minNodeWidth: 0,
            wrappingWidth: 200,
            padding: 9,
            nodeSpacing: 30,
            rankSpacing: 36,
            diagramPadding: 10
          },
          sequence: {
            width: 108,
            height: 32,
            actorMargin: 36,
            messageMargin: 28,
            actorFontWeight: 500
          }
        }
      });
      // The strict renderer can still emit links. Previews are inert, not navigation surfaces.
      const diagram = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['a', 'image', 'foreignObject', 'style', 'animate', 'set', 'animateTransform'],
        RETURN_DOM_FRAGMENT: true
      });
      const root = diagram?.firstElementChild;
      if (!diagram || root?.localName !== 'svg' || !(root instanceof SVGSVGElement))
        throw new Error('Missing sanitized SVG');
      root.style.setProperty('--mermaid-fontFamily', 'var(--mar-font-sans, system-ui, sans-serif)');
      // Only round default boxes. Keep the author's decision and other node shapes intact.
      for (const box of root.querySelectorAll('g.node > rect:not([rx]), rect.actor')) {
        box.setAttribute('rx', '8');
        box.setAttribute('ry', '8');
      }
      for (const box of root.querySelectorAll('.cluster > rect')) {
        box.setAttribute('rx', '12');
        box.setAttribute('ry', '12');
      }
      return diagram;
    };
  }));
}
