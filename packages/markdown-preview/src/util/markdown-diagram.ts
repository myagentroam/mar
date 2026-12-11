import DOMPurify from 'dompurify';

export const mermaidCodeSelector = 'pre > code[class~="language-mermaid" i]';

type DiagramRenderer = (
  source: string,
  dark?: boolean,
  surface?: HTMLElement
) => Promise<DocumentFragment>;
let renderer: Promise<DiagramRenderer> | undefined;
let sequence = 0;
const fontFamily = 'var(--mar-font-sans, system-ui, sans-serif)';

function diagramPalette(dark: boolean, surface?: HTMLElement) {
  const theme = surface ? getComputedStyle(surface) : undefined;
  // Mermaid derives secondary colors before rendering, so pass hex rather than CSS variables.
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
  return {
    darkMode: dark,
    background,
    primaryColor,
    primaryBorderColor,
    primaryTextColor,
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
    useGradient: false,
    dropShadow: 'none',
    fontSize: '14px',
    radius: 8
  };
}

/** Shares the lazy Mermaid runtime and one non-interactive SVG policy across Markdown views. */
export function loadMarkdownDiagramRenderer(): Promise<DiagramRenderer> {
  return (renderer ??= import('mermaid').then(({ default: mermaid }) => {
    let appliedPalette: string | undefined;
    let tail = Promise.resolve();
    return (source, dark = false, surface) => {
      const palette = diagramPalette(dark, surface);
      // Mermaid's config is global. Keep each palette change with its render so dark chat
      // diagrams and light document previews can coexist without rewriting the source.
      const result = tail.then(async () => {
        const paletteKey = JSON.stringify(palette);
        if (appliedPalette !== paletteKey) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            htmlLabels: false,
            suppressErrorRendering: true,
            theme: 'base',
            darkMode: palette.darkMode,
            themeVariables: palette,
            fontFamily,
            // Mermaid applies the top-level font size to sequence labels during layout.
            fontSize: 14,
            flowchart: {
              padding: 9,
              nodeSpacing: 30,
              rankSpacing: 36,
              diagramPadding: 10,
              subGraphTitleMargin: { top: 4, bottom: 8 }
            },
            sequence: {
              width: 108,
              height: 32,
              actorMargin: 36,
              messageMargin: 28,
              actorFontWeight: 500
            },
            // Round rectangular roles only; preserve author-defined shapes and styles.
            themeCSS: `
              .node > rect.basic.label-container:is(:not([rx]), [rx='0']), rect.actor {
                rx: 8px;
                ry: 8px;
              }
              .cluster > rect { rx: 12px; ry: 12px; }
              rect.note, rect.labelBox, .edgeLabel rect { rx: 4px; ry: 4px; }
              .node .label text, .cluster-label text { font-weight: 500; }
              .cluster-label text {
                paint-order: stroke fill;
                stroke: ${palette.tertiaryColor};
                stroke-width: 4px;
                stroke-linejoin: round;
              }
              .flowchart-link, .messageLine0, .messageLine1 {
                stroke-linecap: round;
                stroke-linejoin: round;
              }
            `,
            // Diagram directives cannot opt out of the host's safe rendering settings.
            secure: [
              ...(mermaid.mermaidAPI.defaultConfig.secure ?? []),
              'htmlLabels',
              'dompurifyConfig',
              'themeCSS'
            ]
          });
          appliedPalette = paletteKey;
        }

        const { svg } = await mermaid.render(`mar-mermaid-${++sequence}`, source);
        const diagram = DOMPurify.sanitize(svg, {
          USE_PROFILES: { svg: true, svgFilters: true },
          RETURN_DOM_FRAGMENT: true
        });
        // Let narrow replies scroll rather than shrinking a wide diagram's text below 12px.
        const root = diagram.querySelector('svg');
        const width = root?.viewBox.baseVal.width;
        if (root && width && Number.isFinite(width)) {
          root.style.setProperty('--mar-diagram-readable-width', `${(width * 12) / 14}px`);
        }
        return diagram;
      });
      tail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };
  }));
}
