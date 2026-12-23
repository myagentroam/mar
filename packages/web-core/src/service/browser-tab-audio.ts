import { reactive, ref } from 'vue';

type Track = {
  next: number;
  sources: Set<AudioBufferSourceNode>;
  timer?: ReturnType<typeof setTimeout>;
};

/** A local mixer for one workbench. Never replay audio after the attachment ends. */
export function createBrowserTabAudio() {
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
      return;
    }
    muted.delete(id);
    void context?.resume().catch(() => {});
  }
  function receive(id: string, pcm: string) {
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
      if (running.value) schedule(context, track, pcm);
    } catch {
      // A local output failure must not invalidate the shared picture stream.
      // Drop this block; the next block retries live playback.
      discard(track);
    }
  }
  function schedule(context: AudioContext, track: Track, pcm: string) {
    const now = context.currentTime;
    // Keep a short jitter cushion, but discard late bursts rather than drifting behind video.
    if (track.next > now + 0.2) return;
    const bytes = atob(pcm);
    const buffer = context.createBuffer(1, 1024, 24000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      const word = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
      samples[i] = ((word << 16) >> 16) / 32768;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const sources = track.sources;
    source.onended = () => sources.delete(source);
    if (track.next <= now) track.next = now + 0.06;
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
  return { action, toggle, receive, retain, close };
}
