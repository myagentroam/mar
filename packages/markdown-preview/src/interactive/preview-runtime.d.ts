declare module 'virtual:mar-interactive-preview-runtime' {
  export function mountPreview(
    holder: HTMLElement,
    reveal: () => void,
    fallback: () => void
  ): {
    dispose(): void;
    update(source: string, final: boolean, dark: boolean, label: string): void;
  };
}

declare module 'virtual:mar-preview-icons' {
  export function loadIcons(resolve: (name: string) => object): typeof import('lucide-react');
}
