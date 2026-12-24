import { shallowRef } from 'vue';
type Devices = MediaDevices & {
  setCaptureHandleConfig?: (config: { handle: string; permittedOrigins: string[] }) => void;
};
type Track = MediaStreamTrack & { getCaptureHandle?: () => { handle?: string } | null };
/** Never substitute a different tab or the desktop for the authorized page. */
export function createCapture() {
  const pending = shallowRef<{ start: () => void; reject: () => void }>();
  async function request(signal: AbortSignal) {
    const devices = navigator.mediaDevices as Devices | undefined;
    if (!devices?.setCaptureHandleConfig || !devices.getDisplayMedia)
      throw Error('CAPTURE_UNAVAILABLE');
    const handle = crypto.randomUUID();
    const prompt = Promise.withResolvers<MediaStream>();
    const cancel = () => prompt.reject(Error('CAPTURE_UNAVAILABLE'));
    let stream: MediaStream | undefined;
    const stop = (s?: MediaStream) => s?.getTracks().forEach((t) => t.stop());
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const abort = () => {
      stop(stream);
      cancel();
    };
    deadline.addEventListener('abort', abort, { once: true });
    try {
      devices.setCaptureHandleConfig({ handle, permittedOrigins: [location.origin] });
      pending.value = {
        reject: cancel,
        start() {
          pending.value = undefined;
          void devices
            .getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false })
            .then((s) => {
              if (deadline.aborted) stop(s);
              else prompt.resolve(s);
            }, cancel);
        }
      };
      stream = await prompt.promise;
      deadline.throwIfAborted();
      const track = stream.getVideoTracks()[0] as Track;
      const verify = () => {
        if (track.getCaptureHandle?.()?.handle !== handle || track.readyState !== 'live')
          throw Error('CAPTURE_UNAVAILABLE');
      };
      verify();
      const video = document.createElement('video');
      video.muted = true;
      video.srcObject = stream;
      await video.play();
      verify();
      deadline.throwIfAborted();
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')!.drawImage(video, 0, 0);
      verify();
      return { png: canvas.toDataURL('image/png').split(',')[1] };
    } finally {
      pending.value = undefined;
      deadline.removeEventListener('abort', abort);
      stop(stream);
      devices.setCaptureHandleConfig({ handle: '', permittedOrigins: [] });
    }
  }
  return { pending, request };
}
