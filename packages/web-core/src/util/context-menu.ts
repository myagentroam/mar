/** Browser admission only; a delivered contextmenu request is not classified by input device. */
export function isSupportContextMenu(userAgent = globalThis.navigator?.userAgent ?? ''): boolean {
  if (/\bGecko\/\d+(?:\.\d+)*\s+Firefox\/\d/u.test(userAgent)) return true;
  if (
    !/\bAppleWebKit\/\d/u.test(userAgent) ||
    /\b(?:CriOS|FxiOS|EdgiOS|OPiOS|OPT)\//u.test(userAgent)
  )
    return false;
  if (/\b(?:Chrome|Chromium|HeadlessChrome)\/\d/u.test(userAgent)) return true;
  // Safari 18.2 added PointerEvent context menus; AppleWebKit's build token is not its product version.
  const safari = /\bVersion\/(\d+)\.(\d+)(?:\.\d+)*\s+(?:Mobile\/\S+\s+)?Safari\/\d/u.exec(
    userAgent
  );
  if (!safari) return false;
  const major = Number(safari[1]);
  return major > 18 || (major === 18 && Number(safari[2]) >= 2);
}

/** Confirms that this handler suppressed the native menu before requesting an overlay. */
export function preventNativeContextMenu(event: Event): boolean {
  if (!event.cancelable || event.defaultPrevented) return false;
  event.preventDefault();
  return event.defaultPrevented;
}
