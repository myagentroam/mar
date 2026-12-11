/// <reference path="./preview-frame.d.ts" />
import frameDocument from 'virtual:mar-interactive-preview-frame';

const maxHeight = 1_200;
const maxSource = 48_000;
const tokenNames = [
  '--mar-font-sans',
  '--mar-text-primary',
  '--mar-text-secondary',
  '--mar-text-muted',
  '--mar-font-size-body',
  '--mar-bg-panel',
  '--mar-bg-subtle',
  '--mar-fill-row-hover',
  '--mar-fill-selection',
  '--mar-border-default',
  '--mar-border-subtle',
  '--mar-control-primary-bg',
  '--mar-button-primary-bg',
  '--mar-button-primary-fg',
  '--mar-button-primary-hover',
  '--mar-button-primary-active',
  '--mar-control-focus',
  '--mar-control-bg-color-overlay',
  '--mar-radius-marker',
  '--mar-radius-control',
  '--mar-radius-surface',
  '--mar-link-text',
  '--mar-color-danger-text'
];

type Revision = { source: string; final: boolean; id: number };

/** Owns one persistent frame and coalesces source updates within that fence. */
export function mountPreviewFrame(
  holder: HTMLElement,
  label: string,
  render: () => void,
  fail: () => void
) {
  const frame = document.createElement('iframe');
  frame.title = label;
  frame.sandbox.add('allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.allow =
    "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'";
  frame.style.width = '100%';
  frame.style.height = '1px';
  frame.style.colorScheme = 'light';
  const channel = new MessageChannel();
  let latest: Revision | undefined;
  let sent = 0;
  let sequence = 0;
  let started = false;
  let loaded = false;
  let scheme = 'light';
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(reject, 12_000);
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(deadline);
    clearTimeout(timer);
    clearTimeout(updateTimer);
    channel.port1.close();
    channel.port2.close();
    frame.remove();
  }
  function reject() {
    dispose();
    fail();
  }
  function syncTheme(dark: boolean, title: string) {
    frame.title = title;
    const nextScheme = dark ? 'dark' : 'light';
    if (scheme !== nextScheme) {
      scheme = nextScheme;
      frame.style.colorScheme = scheme;
      if (loaded) frame.contentWindow?.postMessage(scheme, '*');
    }
    const style = getComputedStyle(holder);
    channel.port1.postMessage({
      kind: 'theme',
      scheme,
      tokens: Object.fromEntries(
        tokenNames.map((name) => [name, style.getPropertyValue(name).trim()])
      )
    });
  }
  function send() {
    clearTimeout(updateTimer);
    updateTimer = undefined;
    if (!started || disposed || latest === undefined || latest.id === sent) return;
    sent = latest.id;
    clearTimeout(timer);
    channel.port1.postMessage({
      kind: 'source',
      source: latest.source,
      final: latest.final,
      revision: sent
    });
    if (latest.final) timer = setTimeout(reject, 12_000);
  }
  channel.port1.onmessage = ({ data }) => {
    if (data?.kind === 'started') {
      if (!started) {
        started = true;
        clearTimeout(deadline);
        send();
      }
    } else if (data?.kind === 'failed') reject();
    else if (
      (data?.kind === 'size' || data?.kind === 'rendered') &&
      typeof data.height === 'number' &&
      Number.isFinite(data.height) &&
      data.height >= 0
    ) {
      if (data.kind === 'rendered' && latest?.id === data.revision && latest?.final)
        clearTimeout(timer);
      frame.style.height = `${Math.max(1, Math.min(data.height, maxHeight))}px`;
      if (data.kind === 'rendered') render();
    }
  };
  frame.addEventListener(
    'load',
    () => {
      try {
        loaded = true;
        frame.contentWindow?.postMessage(scheme, '*', [channel.port2]);
      } catch {
        reject();
      }
    },
    { once: true }
  );
  frame.srcdoc = frameDocument;
  holder.append(frame);
  return {
    dispose,
    syncTheme,
    update(source: string, final: boolean) {
      if (disposed || (latest?.source === source && latest?.final === final)) return;
      if (source.length > maxSource) {
        // Ignore unrenderable open revisions without discarding the last usable frame.
        if (final) reject();
        return;
      }
      latest = { source, final, id: ++sequence };
      if (final) send();
      else updateTimer ??= setTimeout(send, 160);
    }
  };
}
