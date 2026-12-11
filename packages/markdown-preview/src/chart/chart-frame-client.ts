/// <reference path="./chart-frame.d.ts" />
import frameDocument from 'virtual:mar-vega-chart-frame';
import { parseChartSpec } from './chart-spec.js';

/** Owns the channel and time bound for a single mounted, opaque Vega-Lite frame. */
export function mountChartFrame(
  holder: HTMLElement,
  source: string,
  label: string,
  dark: boolean
): {
  ready: Promise<boolean>;
  dispose: () => void;
} {
  const spec = parseChartSpec(source);
  const frame = document.createElement('iframe');
  frame.title = label;
  frame.sandbox.add('allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  const channel = new MessageChannel();
  const styles = getComputedStyle(holder);
  const payload = {
    spec,
    scheme: dark ? 'dark' : 'light',
    width: holder.clientWidth,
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
    if (
      !Number.isInteger(data?.width) ||
      data.width < 1 ||
      data.width > 2_400 ||
      !Number.isInteger(data?.height) ||
      data.height < 1 ||
      data.height > 1_800
    ) {
      if (!mounted) dispose();
      return;
    }
    clearTimeout(timer);
    mounted = true;
    frame.style.width = `${data.width}px`;
    frame.style.height = `${data.height}px`;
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
