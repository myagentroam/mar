/** Link web frames to overlapping host samples without duplicating the frame payload. */
export function appendDesktop(
  report: string,
  desktop: {
    animationsAtCopy?: { running: number; loadingRings: number };
    samples: { from: number; to: number }[];
  }
) {
  const web = JSON.parse(report);
  const frames = web.recentLongAnimationFrames as
    { startTimeMs: number; durationMs: number }[] | undefined;
  const origin = web.browser?.performanceTimeOrigin;
  const samples = desktop.samples.map((sample) => ({
    ...sample,
    ...(Array.isArray(frames) && Number.isFinite(origin)
      ? {
          longFrameIndexes: frames.flatMap((frame, index) => {
            const start = origin + frame.startTimeMs;
            return start < sample.to && start + frame.durationMs > sample.from ? [index] : [];
          })
        }
      : {})
  }));
  return JSON.stringify({ ...web, desktop: { ...desktop, samples } }, null, 2);
}
