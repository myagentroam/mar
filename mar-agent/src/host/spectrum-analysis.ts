// Two real channels share one complex FFT. Combining mirrored power (not samples)
// preserves tones even when the channels are in opposite phase.
export const sampleRate = 24000;
export const fftSize = 1024;
const half = fftSize / 2;
const window = Float64Array.from(
  { length: fftSize },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / fftSize)
);
const cos = Float64Array.from({ length: half }, (_, i) => Math.cos((2 * Math.PI * i) / fftSize));
const sin = Float64Array.from({ length: half }, (_, i) => -Math.sin((2 * Math.PI * i) / fftSize));
const reversed = new Uint16Array(fftSize);
for (let i = 1; i < fftSize; i++) reversed[i] = (reversed[i >> 1]! >> 1) | ((i & 1) * half);

function transform(real: Float64Array, imag: Float64Array) {
  for (let span = 1; span < fftSize; span *= 2) {
    for (let base = 0; base < fftSize; base += span * 2) {
      for (let i = base; i < base + span; i++) {
        const j = i + span,
          k = ((i - base) * half) / span;
        const r = real[j]! * cos[k]! - imag[j]! * sin[k]!;
        const s = imag[j]! * cos[k]! + real[j]! * sin[k]!;
        real[j] = real[i]! - r;
        imag[j] = imag[i]! - s;
        real[i] = real[i]! + r;
        imag[i] = imag[i]! + s;
      }
    }
  }
}

/** Bounded streaming reduction. PCM starts at the requested playback position.
 * Columns retain extrema and peak power, independent of decoder chunk boundaries. */
export function analyzeSpectrum(seconds: number, columns: number, channels: number) {
  const samples = Math.round(seconds * sampleRate);
  const hop = Math.max(1, Math.min(240, Math.floor(samples / columns)));
  const low = new Float32Array(columns),
    high = new Float32Array(columns);
  const power = new Float32Array(columns * half);
  const left = new Float64Array(fftSize),
    right = new Float64Array(fftSize);
  const real = new Float64Array(fftSize),
    imag = new Float64Array(fftSize);
  const stride = 2 * channels;
  let pending = Buffer.alloc(0),
    count = 0,
    next = 0;
  function column(sample: number) {
    return Math.floor((sample * columns) / samples);
  }
  function analyze(center: number) {
    for (let i = 0; i < fftSize; i++) {
      const index = (center - half + i) & (fftSize - 1),
        j = reversed[i]!;
      real[j] = left[index]! * window[i]!;
      imag[j] = right[index]! * window[i]!;
    }
    transform(real, imag);
    const begin = column(center),
      end = Math.max(begin + 1, column(Math.min(samples, center + hop)));
    // Periodic Hann coherent gain is 1/2. Fold the two halves, averaging channel power.
    const scale = 8 / (fftSize * fftSize * channels);
    for (let k = 0; k < half; k++) {
      const mirror = (fftSize - k) % fftSize;
      const value =
        (real[k]! ** 2 + imag[k]! ** 2 + real[mirror]! ** 2 + imag[mirror]! ** 2) *
        scale *
        (k === 0 ? 0.25 : 1);
      for (let x = begin; x < end; x++) {
        const index = x * half + k;
        if (value > power[index]!) power[index] = value;
      }
    }
  }
  function push(l: number, r: number) {
    const index = count & (fftSize - 1);
    left[index] = l;
    right[index] = r;
    if (count < samples) {
      // At high zoom, hold each sample across its whole playback span rather
      // than inserting artificial silence between adjacent PCM samples.
      const begin = column(count);
      const end = samples < columns ? column(count + 1) : begin + 1;
      for (let x = begin; x < end; x++) {
        low[x] = Math.min(low[x]!, l, r);
        high[x] = Math.max(high[x]!, l, r);
      }
    }
    count++;
    if (count === next + half && next < samples) {
      analyze(next);
      next += hop;
    }
  }
  return {
    write(chunk: Buffer) {
      const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let i = 0;
      for (; i + stride <= data.length; i += stride)
        push(data.readInt16LE(i) / 32768, channels === 2 ? data.readInt16LE(i + 2) / 32768 : 0);
      pending = Buffer.from(data.subarray(i));
    },
    finish() {
      // Complete the last centered window without stretching a short track to fill the range.
      for (let i = 0; i < half; i++) push(0, 0);
      return { low, high, power };
    }
  };
}
