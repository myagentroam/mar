import DOMPurify from 'dompurify';

export const mermaidCodeSelector = 'pre > code[class~="language-mermaid" i]';

let renderer: Promise<(source: string, dark?: boolean) => Promise<DocumentFragment>> | undefined;
let sequence = 0;

/** Shares the lazy Mermaid runtime and one non-interactive SVG policy across Markdown views. */
export function loadMarkdownDiagramRenderer() {
  return (renderer ??= import('mermaid').then(({ default: mermaid }) => {
    let appliedDark: boolean | undefined;
    let tail = Promise.resolve();
    return (source: string, dark = false) => {
      // Mermaid's config is global. Keep each palette change with its render so dark chat
      // diagrams and light document previews can coexist without rewriting the source.
      const result = tail.then(async () => {
        if (appliedDark !== dark) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            htmlLabels: false,
            suppressErrorRendering: true,
            theme: dark ? 'dark' : 'default',
            darkMode: dark,
            // Diagram directives cannot opt out of the host's safe rendering settings.
            secure: [
              ...(mermaid.mermaidAPI.defaultConfig.secure ?? []),
              'htmlLabels',
              'dompurifyConfig',
              'themeCSS'
            ]
          });
          appliedDark = dark;
        }

        const { svg } = await mermaid.render(`mar-mermaid-${++sequence}`, source);
        return DOMPurify.sanitize(svg, {
          USE_PROFILES: { svg: true, svgFilters: true },
          RETURN_DOM_FRAGMENT: true
        });
      });
      tail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };
  }));
}
