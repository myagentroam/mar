import type { OpusDecoder } from 'opus-decoder';
import { reactive, ref } from 'vue';

export function supportsBrowserOpus() {
  return typeof AudioContext !== 'undefined' && typeof WebAssembly !== 'undefined';
}

type Track = {
  decoder?: OpusDecoder;
  loading?: Promise<void>;
  retryAfter?: number;
  next: number;
  sources: Set<AudioBufferSourceNode>;
  timer?: ReturnType<typeof setTimeout>;
};

/** A local mixer for one workbench. Never replay audio after the attachment ends. */
export function createBrowserTabAudio(onMuted?: (ids: string[]) => void) {
  const tracks = new Map<string, Track>();
  const sounding = reactive(new Set<string>());
  const muted = reactive(new Set<string>());
  const running = ref(false);
  let context: AudioContext | undefined;
  function action(id: string) {
    if (muted.has(id)) return 'unmuteTab';
    if (sounding.has(id)) return running.value ? 'muteTab' : 'playTab';
  }
  function discard(track: Track) {
    delete track.loading;
    track.decoder?.free();
    delete track.decoder;
    for (const node of track.sources) node.stop();
    track.sources.clear();
    track.next = 0;
  }
  function syncPlayback() {
    const active = context?.state === 'running';
    // Audio time freezes while suspended. Do not play pre-interruption samples on resume.
    if (running.value && !active) for (const track of tracks.values()) discard(track);
    running.value = active;
  }
  function stop(id: string) {
    const track = tracks.get(id);
    if (!track) return;
    clearTimeout(track.timer);
    discard(track);
    tracks.delete(id);
    sounding.delete(id);
  }
  function toggle(id: string) {
    if (action(id) === 'muteTab') {
      muted.add(id);
      stop(id);
      onMuted?.([...muted]);
      return;
    }
    if (muted.delete(id)) onMuted?.([...muted]);
    void context?.resume().catch(() => {});
  }
  function receive(id: string, data: Uint8Array<ArrayBuffer>) {
    if (muted.has(id)) return;
    let track = tracks.get(id);
    if (!track) {
      track = { next: 0, sources: new Set() };
      tracks.set(id, track);
      sounding.add(id);
    }
    clearTimeout(track.timer);
    track.timer = setTimeout(() => stop(id), 1200);
    try {
      if (!context) {
        context = new AudioContext();
        context.onstatechange = syncPlayback;
      }
      syncPlayback();
      if (!running.value) return;
      if (!track.decoder) {
        if (!track.loading && performance.now() >= (track.retryAfter ?? 0))
          track.loading = loadDecoder(track);
        return;
      }
      const frame = track.decoder.decodeFrame(data);
      if (frame.errors.length || frame.samplesDecoded !== 960 || frame.sampleRate !== 48000) return;
      schedule(context, track, frame.channelData[0]!);
    } catch {
      // A local output failure must not invalidate the shared picture stream.
      // Drop this block; the next block retries live playback.
      discard(track);
    }
  }
  // Drop live packets during initialization. A muted, suspended or closed track
  // must never adopt a decoder from a previous playback interval.
  function loadDecoder(track: Track) {
    const loading = import('opus-decoder')
      .then(async ({ OpusDecoder }) => {
        if (track.loading !== loading) return;
        const decoder = new OpusDecoder({ channels: 1 });
        await decoder.ready;
        if (track.loading === loading) track.decoder = decoder;
        else decoder.free();
      })
      .catch(() => {
        if (track.loading !== loading) return;
        // A failed import or WASM startup must not be retried at the 50 Hz packet rate.
        track.retryAfter = performance.now() + 1000;
        delete track.loading;
      });
    return loading;
  }
  function schedule(context: AudioContext, track: Track, samples: Float32Array) {
    const now = context.currentTime;
    // Keep a short jitter cushion, but discard late bursts rather than drifting behind video.
    if (track.next > now + 0.2) return;
    const buffer = context.createBuffer(1, samples.length, 48000);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const sources = track.sources;
    source.onended = () => sources.delete(source);
    if (track.next <= now) {
      // A short stall often releases several packets together. Leave one packet
      // of scheduling headroom rather than adding a full startup gap each time.
      const brief = track.next > 0 && now - track.next < 0.06;
      track.next = now + (brief ? buffer.duration : 0.06);
    }
    source.start(track.next);
    sources.add(source);
    track.next += buffer.duration;
  }
  function retain(tabs: readonly { id: string }[]) {
    const ids = new Set(tabs.map((tab) => tab.id));
    for (const id of tracks.keys()) if (!ids.has(id)) stop(id);
    for (const id of muted) if (!ids.has(id)) muted.delete(id);
  }
  function close() {
    for (const id of tracks.keys()) stop(id);
    if (context) {
      context.onstatechange = null;
      void context.close().catch(() => {});
      context = undefined;
    }
    running.value = false;
  }
  return { action, toggle, receive, retain, close, muted: () => [...muted] };
}
