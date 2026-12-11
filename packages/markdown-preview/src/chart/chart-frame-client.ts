/// <reference path="./chart-frame.d.ts" />
import frameDocument from 'virtual:mar-vega-chart-frame';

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
  const timer = setTimeout(() => dispose(), 5_000);
  function dispose(): void {
    clearTimeout(timer);
    channel.port1.close();
    frame.remove();
    channel.port2.close();
    finish(false);
  }
  channel.port1.onmessage = ({ data }) => {
    // The timeout covers frame startup, not Vega's compilation or external data requests.
    if (data?.started === true) {
      clearTimeout(timer);
      return;
    }
    if (
      (data?.height !== null && (!Number.isFinite(data?.height) || data.height < 0)) ||
      (data?.width !== null && (!Number.isFinite(data?.width) || data.width < 0))
    ) {
      if (!mounted) dispose();
      return;
    }
    clearTimeout(timer);
    mounted = true;
    frame.style.width = data.width === null ? '100%' : `${data.width}px`;
    if (data.height !== null) frame.style.height = `${data.height}px`;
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
