/// <reference path="./chart-frame.d.ts" />
import frameDocument from 'virtual:mar-vega-chart-frame';

// Bound the embedded surface, not the Vega-Lite specification or its data.
const MAX_FRAME_DIMENSION = 8_192;

function validDimension(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

/** Owns the bootstrap channel and layout of a single opaque Vega-Lite frame. */
export function mountChartFrame(
  holder: HTMLElement,
  source: string,
  label: string,
  dark: boolean
): {
  ready: Promise<boolean>;
  dispose: () => void;
} {
  const frame = document.createElement('iframe');
  frame.title = label;
  frame.sandbox.add('allow-scripts', 'allow-popups');
  frame.referrerPolicy = 'no-referrer';
  frame.style.width = '100%';
  frame.style.height = '300px';
  const channel = new MessageChannel();
  const styles = getComputedStyle(holder);
  const payload = {
    source,
    scheme: dark ? 'dark' : 'light',
    foreground: styles.color,
    muted: styles.getPropertyValue('--mar-text-secondary').trim() || styles.color,
    border: styles.getPropertyValue('--mar-border-default').trim() || 'gray'
  };
  let finish!: (success: boolean) => void;
  let mounted = false;
  const ready = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let timer = setTimeout(dispose, 5_000);
  function dispose(): void {
    clearTimeout(timer);
    channel.port1.close();
    frame.remove();
    channel.port2.close();
    finish(false);
  }
  channel.port1.onmessage = ({ data }) => {
    // Start a separate, longer deadline for the first render and its external data.
    if (data?.started === true) {
      clearTimeout(timer);
      timer = setTimeout(dispose, 30_000);
      return;
    }
    const { width, height } = data ?? {};
    if (!validDimension(width) || !validDimension(height)) {
      if (!mounted) dispose();
      return;
    }
    if (!mounted && ((width ?? 0) > MAX_FRAME_DIMENSION || (height ?? 0) > MAX_FRAME_DIMENSION)) {
      dispose();
      return;
    }
    clearTimeout(timer);
    mounted = true;
    frame.style.width = width === null ? '100%' : `${Math.min(width, MAX_FRAME_DIMENSION)}px`;
    if (height !== null) frame.style.height = `${Math.min(height, MAX_FRAME_DIMENSION)}px`;
    finish(true);
  };
  frame.addEventListener(
    'load',
    () => {
      // An opaque iframe cannot be addressed by origin. Only its own Window receives this port.
      try {
        frame.contentWindow?.postMessage(payload, '*', [channel.port2]);
      } catch {
        dispose();
      }
    },
    { once: true }
  );
  frame.srcdoc = frameDocument;
  holder.append(frame);
  return { ready, dispose };
}
