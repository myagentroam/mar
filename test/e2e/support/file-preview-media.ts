import type { Page } from '@playwright/test';

// Detail previews preserve the source bytes when no resizing is necessary.
export const onePixelPreview = {
  contentType: 'image/png',
  headers: { 'x-mar-image-resized': '0' },
  body: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
};

export function onePagePdf(): Buffer {
  const stream = 'BT /F1 18 Tf 72 720 Td (MyAgentRoam PDF) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ];
  let source = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source));
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(source);
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  source += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  source += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(source);
}

export function silentWave(dataBytes = 21 * 1024 * 1024): Buffer {
  const audio = Buffer.alloc(44 + dataBytes);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(44100, 24);
  audio.writeUInt32LE(88200, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  return audio;
}

export async function recordWebm(page: Page, size = { width: 64, height: 64 }): Promise<Buffer> {
  const video = await page.evaluate(async ({ width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d')!;
    const stream = canvas.captureStream(24);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const parts: Blob[] = [];
    recorder.ondataavailable = (event) => parts.push(event.data);
    const complete = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(parts));
      recorder.onerror = () => reject(new Error('MEDIA_FIXTURE_RECORDING_FAILED'));
    });
    const interval = setInterval(() => {
      context.fillStyle = '#336699';
      context.fillRect(0, 0, width, height);
    }, 40);
    try {
      recorder.start();
      await new Promise((resolve) => setTimeout(resolve, 600));
      recorder.stop();
      const blob = await complete;
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    } finally {
      clearInterval(interval);
      for (const track of stream.getTracks()) track.stop();
    }
  }, size);
  return Buffer.from(video);
}
