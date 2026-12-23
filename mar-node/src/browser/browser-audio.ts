import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Worker } from 'playwright';

// Chromium identifies unpacked extensions by their absolute path in the launch namespace.
export function audioExtensionId(path: string) {
  return createHash('sha256')
    .update(path, process.platform === 'win32' ? 'utf16le' : 'utf8')
    .digest('hex')
    .slice(0, 32)
    .replace(/./gu, (d) => String.fromCharCode(97 + parseInt(d, 16)));
}

// Keep media objects inside an extension document. Only the internal worker can request
// a tab stream; getTargets maps Chrome tab IDs to Playwright targets without matching URLs.
export const audioWorker = String.raw`
chrome.runtime.onInstalled.addListener(() => {});
chrome.runtime.onStartup.addListener(() => {});
const frames = new Map();
let wake,
  enabled = false,
  updating = Promise.resolve(),
  retry;
chrome.runtime.onMessage.addListener((frame, sender) => {
  if (!enabled || sender.url !== chrome.runtime.getURL('audio.html')) return;
  if (frame.ended) {
    changed();
    return;
  }
  frames.set(frame.target, frame);
  wake?.();
});
async function sync() {
  clearTimeout(retry);
  if (!enabled) {
    if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    frames.clear();
    wake?.();
    return;
  }
  if (!(await chrome.offscreen.hasDocument()))
    await chrome.offscreen.createDocument({
      url: 'audio.html',
      reasons: ['USER_MEDIA'],
      justification: 'Stream browser tab sound to the attached workbench'
    });
  const targets = await chrome.debugger.getTargets();
  const tabs = await chrome.tabs.query({});
  const wanted = [];
  for (const tab of tabs) {
    if (!tab.audible && !tab.active) continue;
    const target = targets.find((t) => t.type === 'page' && t.tabId === tab.id);
    if (target) wanted.push({ id: tab.id, target: target.id });
  }
  const missing = await chrome.runtime.sendMessage({ wanted });
  for (const item of missing) {
    try {
      const stream = await chrome.tabCapture.getMediaStreamId({ targetTabId: item.id });
      if (!(await chrome.runtime.sendMessage({ ...item, stream }))) retryLater();
    } catch {
      retryLater();
    }
  }
}
function update() {
  return (updating = updating.catch(() => {}).then(sync));
}
function retryLater() {
  clearTimeout(retry);
  if (enabled) retry = setTimeout(changed, 1500);
}
function changed() {
  if (enabled) update().catch(retryLater);
}
chrome.tabs.onActivated.addListener(changed);
chrome.tabs.onRemoved.addListener(changed);
chrome.tabs.onUpdated.addListener((id, info) => {
  if ('audible' in info) changed();
});
globalThis.audioEnabled = (value) => {
  enabled = value;
  if (!enabled) {
    frames.clear();
    wake?.();
  }
  return update();
};
globalThis.audioRead = async () => {
  if (!frames.size && enabled)
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, 1000);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  const batch = Array.from(frames.values());
  frames.clear();
  return batch;
};
`;

const documentScript = String.raw`
const captures = new Map();
const context = new AudioContext({ sampleRate: 24000 });
const ready = context.audioWorklet.addModule('samples.js');
async function capture({ target, stream }) {
  const media = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: stream } },
    video: false
  });
  try {
    await ready;
    await context.resume();
    const source = context.createMediaStreamSource(media);
    const sink = new AudioWorkletNode(context, 'samples', {
      channelCountMode: 'explicit',
      channelCount: 1
    });
    sink.port.onmessage = ({ data }) =>
      chrome.runtime
        .sendMessage({ target, pcm: btoa(String.fromCharCode(...new Uint8Array(data))) })
        .catch(() => {});
    source.connect(sink).connect(context.destination);
    captures.set(target, () => {
      source.disconnect();
      sink.disconnect();
      sink.port.close();
      media.getTracks().forEach((t) => t.stop());
      captures.delete(target);
    });
    media.getAudioTracks()[0].onended = () => {
      captures.get(target)?.();
      chrome.runtime.sendMessage({ ended: true }).catch(() => {});
    };
  } catch (e) {
    media.getTracks().forEach((t) => t.stop());
    throw e;
  }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.wanted) {
    for (const [target, stop] of captures)
      if (!message.wanted.some((t) => t.target === target)) stop();
    reply(message.wanted.filter((t) => !captures.has(t.target)));
    return;
  }
  if (message.stream) {
    capture(message).then(
      () => reply(true),
      () => reply(false)
    );
    return true;
  }
});
`;

// 1024 signed samples per block. No physical output, storage or silent traffic.
const processor = String.raw`
registerProcessor(
  'samples',
  class extends AudioWorkletProcessor {
    block = new Int16Array(1024);
    index = 0;
    audible = false;
    process(inputs) {
      const channel = inputs[0]?.[0];
      if (!channel) return true;
      for (const sample of channel) {
        const value = Math.round(Math.min(1, Math.max(-1, sample)) * 32767);
        if (Math.abs(value) > 2) this.audible = true;
        this.block[this.index++] = value;
        if (this.index === this.block.length) {
          if (this.audible) this.port.postMessage(this.block.buffer);
          this.index = 0;
          this.audible = false;
        }
      }
      return true;
    }
  }
);
`;
export async function writeAudioDocuments(directory: string) {
  await Promise.all(
    Object.entries({
      'audio.html': '<script src="audio.js"></script>',
      'audio.js': documentScript,
      'samples.js': processor
    }).map(([name, source]) => writeFile(join(directory, name), source, { mode: 0o600 }))
  );
}

type Receiver = (target: string, pcm: string) => void;
type AudioWorker = {
  audioEnabled: (enabled: boolean) => Promise<void>;
  audioRead: () => Promise<{ target: string; pcm: string }[]>;
};
/** One bounded reader per browser, shared by concurrent authorized attachments. */
export class BrowserAudio {
  private readonly listeners = new Set<Receiver>();
  private running = false;
  private generation = 0;
  constructor(private readonly worker: Worker) {}
  subscribe(receiver: Receiver) {
    this.listeners.add(receiver);
    if (!this.running) void this.run();
    return () => {
      if (this.listeners.delete(receiver) && !this.listeners.size) this.generation++;
    };
  }
  private async run() {
    this.running = true;
    const closed = () => {
      this.listeners.clear();
      this.generation++;
    };
    this.worker.once('close', closed);
    while (this.listeners.size) {
      const generation = this.generation;
      try {
        await this.worker.evaluate(() => (globalThis as unknown as AudioWorker).audioEnabled(true));
        while (generation === this.generation) {
          const frames = await this.worker.evaluate(() =>
            (globalThis as unknown as AudioWorker).audioRead()
          );
          if (generation !== this.generation) break;
          for (const { target, pcm } of frames)
            for (const receive of this.listeners) receive(target, pcm);
        }
      } catch {
        if (this.listeners.size) await new Promise((resolve) => setTimeout(resolve, 1000));
      } finally {
        await this.worker
          .evaluate(() => (globalThis as unknown as AudioWorker).audioEnabled(false))
          .catch(() => {});
      }
    }
    this.worker.off('close', closed);
    this.running = false;
  }
}
