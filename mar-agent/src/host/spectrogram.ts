// Render one bounded PNG from the streaming reduction. Both panels share
// the same horizontal extent; labels use absolute playback seconds.
import { loadSharp } from '../shared/sharp.js';
import { analyzeSpectrum, fftSize, sampleRate } from './spectrum-analysis.js';

const width = 1536,
  height = 768,
  left = 100,
  columns = 1320,
  top = 182,
  bottom = 706;
export const spectrumPixels = width * height;
const maxMel = Math.log1p(8000 / 700);
const yAt = (hz: number) => Math.round(bottom - ((bottom - top) * Math.log1p(hz / 700)) / maxMel);
const binAt = (y: number) =>
  (700 * Math.expm1(((bottom - y) * maxMel) / (bottom - top)) * fftSize) / sampleRate;

// The same fixed dBFS palette applies to every interval, including silence.
const colors = [
  [10, 14, 30],
  [28, 27, 64],
  [65, 44, 117],
  [143, 49, 126],
  [216, 73, 98],
  [252, 145, 64],
  [255, 235, 119],
  [255, 255, 236]
];
const palette = Array.from({ length: 256 }, (_, n) => {
  const v = (n * (colors.length - 1)) / 255,
    i = Math.min(Math.floor(v), colors.length - 2);
  return colors[i]!.map((c, j) => Math.round(c + (colors[i + 1]![j]! - c) * (v - i)));
});

/** Both panels use precisely the same playback-time grid. Only local numeric labels enter SVG. */
function axes(start: number, end: number) {
  const svg = [
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><g fill="#e5edf8" font-family="sans-serif" font-size="18">`
  ];
  const label = (x: number, y: number, s: string, anchor = 'end') =>
    svg.push(`<text x="${x}" y="${y}" text-anchor="${anchor}">${s}</text>`);
  const rule = (x: number, y: number, x2: number, y2: number) =>
    svg.push(`<path d="M${x} ${y}L${x2} ${y2}" stroke="#ccd9ed" stroke-opacity="0.22"/>`);
  for (const [y, value] of [
    [20, '+1'],
    [87, '0'],
    [154, '-1']
  ] as const) {
    label(left - 12, y + 5, value);
    rule(left, y, left + columns, y);
  }
  for (const hz of [0, 250, 500, 1000, 2000, 3000, 4000, 6000, 8000]) {
    const y = yAt(hz);
    rule(left, y, left + columns, y);
    label(left - 12, y + 6, hz >= 1000 ? `${hz / 1000} kHz` : `${hz} Hz`);
  }
  const duration = end - start;
  const unit = 10 ** Math.floor(Math.log10(duration / 11));
  const step = unit * [1, 2, 5, 10].find((n) => n * unit >= duration / 11)!;
  // Match the decoder's microsecond clock even at sub-millisecond zoom.
  const mark = (x: number, time: number) => {
    rule(x, 20, x, bottom);
    label(x, bottom + 36, `${Number(time.toFixed(6))}s`, 'middle');
  };
  mark(left, start);
  mark(left + columns, end);
  for (let i = 0; i <= 11; i++) {
    const t = (Math.ceil(start / step) + i) * step,
      offset = ((t - start) / duration) * columns;
    if (offset > 115 && offset < columns - 115) mark(left + Math.round(offset), t);
  }
  label(1490, top - 16, 'dBFS', 'middle');
  for (let i = 0; i <= 6; i++) label(1516, top + ((bottom - top) * i) / 6 + 6, String(-15 * i));
  return Buffer.from(svg.join('') + '</g></svg>');
}

export function spectrogram(start: number, end: number, channels: number) {
  const analysis = analyzeSpectrum(end - start, columns, channels);
  return {
    write: analysis.write,
    async render(signal: AbortSignal) {
      signal.throwIfAborted();
      const sharp = await loadSharp();
      signal.throwIfAborted();
      const { low, high, power } = analysis.finish();
      const image = Buffer.alloc(width * height * 3, Buffer.from([10, 14, 30]));
      const pixel = (x: number, y: number, rgb: number[]) => image.set(rgb, (y * width + x) * 3);
      for (let x = 0; x < columns; x++) {
        for (let y = Math.round(87 - high[x]! * 67); y <= Math.round(87 - low[x]! * 67); y++)
          pixel(left + x, y, [93, 218, 212]);
      }
      // A high-frequency pixel can cover several bins; never skip a narrow tone.
      for (let y = top; y <= bottom; y++) {
        const first = Math.max(0, Math.round(binAt(y + 0.5))),
          last = Math.round(binAt(y - 0.5));
        for (let x = 0; x < columns; x++) {
          let peak = 0;
          for (let k = first; k <= last; k++) peak = Math.max(peak, power[(x * fftSize) / 2 + k]!);
          const level = Math.round(255 * (1 + Math.log10(peak) / 9));
          pixel(left + x, y, palette[Math.max(0, Math.min(255, level))]!);
        }
        for (let x = 1444; x < 1462; x++)
          pixel(x, y, palette[Math.round((255 * (bottom - y)) / (bottom - top))]!);
      }
      signal.throwIfAborted();
      return sharp(image, { raw: { width, height, channels: 3 } })
        .composite([{ input: axes(start, end) }])
        .png()
        .toBuffer();
    }
  };
}
