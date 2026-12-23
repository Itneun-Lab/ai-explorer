/** Default device name on the pairing screen, from what the browser says it runs on. */
export function guessDeviceName(userAgent: string, maxTouchPoints = 0): string {
  if (/iPhone|iPod/.test(userAgent)) return 'iPhone';
  // iPadOS Safari presents itself as a Mac; touch points give it away.
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(userAgent)) return /Mobile/.test(userAgent) ? 'Android 휴대폰' : 'Android 태블릿';
  return 'PC 브라우저';
}

export function isIos(userAgent: string, maxTouchPoints = 0): boolean {
  return /iPhone|iPod|iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}
