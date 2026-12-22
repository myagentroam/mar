declare module 'virtual:mar-interactive-preview-runtime' {
  export function mountPreview(
    holder: HTMLElement,
    reveal: (revealGroups?: () => boolean) => void,
    fallback: () => void
  ): {
    dispose(): void;
    update(source: string, final: boolean, dark: boolean, label: string): void;
  };
}
