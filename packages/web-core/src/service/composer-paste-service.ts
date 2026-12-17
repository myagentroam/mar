const LONG_PASTE_CHARACTERS = 3_000;

export function isLongComposerPaste(text: string): boolean {
  return text.length >= LONG_PASTE_CHARACTERS;
}

export function createLongTextAttachment(text: string, now = new Date()): File {
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('');
  return new File([text], `pasted-text-${stamp}.txt`, {
    type: 'text/plain;charset=utf-8'
  });
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
