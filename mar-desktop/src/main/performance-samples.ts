import type { ProcessMetric } from 'electron';

/** Project only the main, active workbench and GPU processes. Never export PIDs. */
export function cpuUsage(metrics: ProcessMetric[], rendererPid: number) {
  function cpu(metric?: ProcessMetric) {
    const value = metric?.cpu.percentCPUUsage;
    return value !== undefined && Number.isFinite(value) && value >= 0
      ? Math.round(value * 100) / 100
      : null;
  }
  return {
    main: cpu(metrics.find((m) => m.type === 'Browser')),
    renderer: cpu(metrics.find((m) => m.type === 'Tab' && m.pid === rendererPid)),
    gpuProcess: cpu(metrics.find((m) => m.type === 'GPU'))
  };
}

/** Electron returns deltas since the previous successful read, not instantaneous CPU. */
export function cpuSampler(read: () => ReturnType<typeof cpuUsage>) {
  let primed = false;
  return () => {
    try {
      const value = read();
      if (primed) return value;
      primed = true;
    } catch {
      // A process may disappear during sampling. Never attribute a gap to the next interval.
      primed = false;
    }
    return { main: null, renderer: null, gpuProcess: null };
  };
}

/** Electron's complete GPU dictionary also contains private machine identifiers. */
export function graphicsDevice(raw: unknown) {
  const info = raw as
    | {
        gpuDevice?: { active?: boolean; deviceString?: string; driverVersion?: string }[];
        auxAttributes?: { glRenderer?: string };
      }
    | undefined;
  const devices = info?.gpuDevice;
  const device = devices?.find((d) => d.active) ?? devices?.[0];
  return {
    model: device?.deviceString || info?.auxAttributes?.glRenderer || null,
    driver: device?.driverVersion || null
  };
}
