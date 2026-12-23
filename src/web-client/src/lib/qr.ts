import { encode } from 'uqr';

/** Quiet zone (in modules) around the code: scanners need a light margin. */
export const QR_BORDER = 4;

export interface QrModel {
  /** Modules per side, quiet zone included. */
  size: number;
  /** SVG path data: one rect per horizontal run of dark modules. */
  d: string;
}

/** A module matrix (true = dark, border included) as SVG path data. */
export function qrPath(data: readonly (readonly boolean[])[]): QrModel {
  const size = data.length;
  let d = '';
  for (let y = 0; y < size; y++) {
    const row = data[y] ?? [];
    let x = 0;
    while (x < size) {
      if (!row[x]) { x++; continue; }
      let end = x;
      while (end < size && row[end]) end++;
      d += `M${x} ${y}h${end - x}v1h${x - end}z`;
      x = end;
    }
  }
  return { size, d };
}

/** The text as a QR model (dark on a light background is the caller's job); null when it cannot be encoded. */
export function qrModel(text: string): QrModel | null {
  try {
    const { data } = encode(text, { ecc: 'M', border: QR_BORDER });
    return qrPath(data);
  } catch {
    return null;
  }
}
