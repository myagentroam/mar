import { MarMessageBox } from '../message-box-service.js';
import { translate as t } from '../locale-preference-service.js';

type Devices = MediaDevices & {
  setCaptureHandleConfig?: (config: { handle: string; permittedOrigins: string[] }) => void;
};
type Track = MediaStreamTrack & { getCaptureHandle?: () => { handle?: string } | null };
/** Never substitute a different tab or the desktop for the authorized page. */
export async function captureTab(target: string, signal: AbortSignal) {
  const devices = navigator.mediaDevices as Devices | undefined;
  if (!devices?.setCaptureHandleConfig || !devices.getDisplayMedia)
    throw Error('CAPTURE_UNAVAILABLE');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const title = t('miniApps.capture');
  try {
    await MarMessageBox.confirm([target, t('miniApps.captureHint')].join('\n\n'), title, {
      confirmButtonText: title,
      signal: deadline
    });
  } catch {
    throw Error('CAPTURE_UNAVAILABLE');
  }
  deadline.throwIfAborted();
  const handle = crypto.randomUUID();
  const interrupted = Promise.withResolvers<never>();
  const cancel = () => interrupted.reject(Error('CAPTURE_UNAVAILABLE'));
  let stream: MediaStream | undefined;
  deadline.addEventListener('abort', cancel, { once: true });
  try {
    devices.setCaptureHandleConfig({ handle, permittedOrigins: [location.origin] });
    const options = {
      video: { displaySurface: 'browser' },
      audio: false,
      selfBrowserSurface: 'include'
    };
    // The browser picker cannot be dismissed programmatically. Dispose late results here.
    const selected = devices.getDisplayMedia(options).then(
      (media) => {
        if (deadline.aborted) media.getTracks().forEach((track) => track.stop());
        else stream = media;
        return media;
      },
      () => {
        throw Error('CAPTURE_UNAVAILABLE');
      }
    );
    const media = await Promise.race([selected, interrupted.promise]);
    deadline.throwIfAborted();
    const track = media.getVideoTracks()[0] as Track;
    const verify = () => {
      if (track.getCaptureHandle?.()?.handle !== handle || track.readyState !== 'live')
        throw Error('CAPTURE_UNAVAILABLE');
    };
    verify();
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = media;
    await Promise.race([video.play(), interrupted.promise]);
    verify();
    deadline.throwIfAborted();
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    verify();
    return { png: canvas.toDataURL('image/png').split(',')[1] };
  } finally {
    deadline.removeEventListener('abort', cancel);
    stream?.getTracks().forEach((track) => track.stop());
    devices.setCaptureHandleConfig({ handle: '', permittedOrigins: [] });
  }
}
