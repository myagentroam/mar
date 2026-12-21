import type { MediaAudio, MediaFrame, MediaBytes } from '../model/media.js';

export interface FrameSelection {
  fps: number;
  size?: { width: number; height: number };
  crop?: { x: number; y: number; width: number; height: number };
}
export interface MediaSelection {
  startSeconds: number;
  endSeconds: number;
  audio: boolean;
  spectrogram?: boolean;
  frames?: FrameSelection;
}
export interface HostMediaSource {
  readonly durationSeconds: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly hasAudio: boolean;
  read(
    selection: MediaSelection,
    signal: AbortSignal
  ): Promise<{
    frames: MediaFrame[];
    spectrogram?: MediaBytes;
    audio?: MediaAudio & { startSeconds: number };
  }>;
}
/** The returned source is immutable. No file descriptors survive an operation. */
export interface HostMediaPort {
  open(
    input: { path: string } | { audio: MediaAudio },
    signal: AbortSignal
  ): Promise<HostMediaSource>;
}
