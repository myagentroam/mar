export function resolvedColorToHex(value: string): string {
  const hex = tryResolvedColorToHex(value);
  if (!hex) throw new Error('UNSUPPORTED_BUILTIN_THEME_COLOR');
  return hex;
}

/** Parse whole computed channels: a small sRGB component may include a signed exponent. */
export function tryResolvedColorToHex(value: string): string | undefined {
  const body = /^(?:rgba?\(|color\(srgb )([^()]+)\)$/u.exec(value)?.[1];
  if (!body) return;
  const channels = body
    .trim()
    .split(/[ ,/]+/u)
    .map(Number);
  if ((channels.length !== 3 && channels.length !== 4) || !channels.every(Number.isFinite)) return;
  const scale = value.startsWith('color(') ? 255 : 1;
  const hex = channels
    .slice(0, 3)
    .map((channel) =>
      Math.round(Math.max(0, Math.min(255, channel * scale)))
        .toString(16)
        .padStart(2, '0')
    )
    .join('');
  const alpha = channels[3];
  return `#${hex}${
    alpha === undefined || alpha >= 1
      ? ''
      : Math.round(Math.max(0, alpha) * 255)
          .toString(16)
          .padStart(2, '0')
  }`;
}
