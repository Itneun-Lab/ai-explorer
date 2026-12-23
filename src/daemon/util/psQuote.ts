/**
 * A PowerShell single-quoted string literal for any text. PowerShell ends a
 * single-quoted string at any of five quote characters, not only the ASCII
 * one: ' and the typographic ‘ ’ ‚ ‛ (a folder named "Kim’s data" is
 * enough). Doubling each one keeps it as text.
 */
export function psLiteral(text: string): string {
  return `'${text.replace(/['‘’‚‛]/g, (q) => q + q)}'`;
}
