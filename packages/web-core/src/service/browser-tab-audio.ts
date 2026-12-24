import { reactive, ref } from 'vue';

const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 };
export async function supportsBrowserOpus() {
  if (
    typeof AudioContext === 'undefined' ||
    typeof AudioDecoder === 'undefined' ||
    typeof EncodedAudioChunk === 'undefined'
  )
    return false;
  try {
    return (await AudioDecoder.isConfigSupported(config)).supported === true;
  } catch {
    return false;
  }
}

type Track = {
  decoder?: AudioDecoder;
  timestamp: number;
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
    if (track.decoder?.state === 'configured') track.decoder.close();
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
      track = { timestamp: 0, next: 0, sources: new Set() };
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
      track.decoder ??= createDecoder(context, track);
      if (track.decoder.decodeQueueSize >= 4) return;
      track.decoder.decode(
        new EncodedAudioChunk({ type: 'key', timestamp: track.timestamp, data })
      );
      track.timestamp += 20000;
    } catch {
      // A local output failure must not invalidate the shared picture stream.
      // Drop this block; the next block retries live playback.
      discard(track);
    }
  }
  function createDecoder(output: AudioContext, track: Track) {
    const decoder = new AudioDecoder({
      output(frame) {
        try {
          if (track.decoder !== decoder || output.state !== 'running') return;
          schedule(output, track, frame);
        } catch {
          discard(track);
        } finally {
          frame.close();
        }
      },
      error() {
        if (track.decoder === decoder) discard(track);
      }
    });
    decoder.configure(config);
    return decoder;
  }
  function schedule(context: AudioContext, track: Track, frame: AudioData) {
    const now = context.currentTime;
    // Keep a short jitter cushion, but discard late bursts rather than drifting behind video.
    if (track.next > now + 0.2 || frame.numberOfFrames !== 960 || frame.sampleRate !== 48000)
      return;
    const buffer = context.createBuffer(1, frame.numberOfFrames, frame.sampleRate);
    frame.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' });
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
  return { action, toggle, receive, retain, close, muted: () => [...muted] };
}
