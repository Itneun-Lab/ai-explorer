/** Reading loosely typed JSON answers: a value of the wrong shape is `not reported`. */

export function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
export function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}
/** A finite number, or a numeric string; anything else is "not reported". */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
}
export function parseJson(text: string): Record<string, unknown> | null {
  try { return obj(JSON.parse(text)); } catch { return null; }
}
