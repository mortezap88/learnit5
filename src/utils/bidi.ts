export interface BidiRun {
  text: string;
  isolateLtr: boolean;
}

// Matches a contiguous English/technical token sequence (e.g. "Baseband CPU/Modem",
// "RF Transceiver/WTR", "BB PMIC", "IMEI", "PA", "MIPI DSI", "±5V", "+4.6V", "-2.4V")
// without swallowing surrounding Persian punctuation, parentheses, or spaces.
const LTR_RUN_RE =
  /(?:[±+\-]\d+(?:\.\d+)?[A-Za-zΩμµ%°][A-Za-z0-9_./+\-:#Ωμµ%°]*|[A-Za-z][A-Za-z0-9_./+\-:#Ωμµ%°]*(?:\s+(?:[±+\-]\d+(?:\.\d+)?[A-Za-z0-9_./+\-:#Ωμµ%°]*|[A-Za-z][A-Za-z0-9_./+\-:#Ωμµ%°]*|\d+(?:\.\d+)?[A-Za-zΩμµ%°][A-Za-z0-9_./+\-:#Ωμµ%°]*))*)/g;

const TRAILING_PUNCT_RE = /[.,:;!?]+$/;

/**
 * Splits plain text into runs so Latin/technical spans inside RTL prose can be
 * wrapped in `<bdi dir="ltr">` (`unicode-bidi: isolate`) without flipping
 * surrounding Persian words or punctuation.
 */
export function splitBidiRuns(text: string, baseDir: 'rtl' | 'ltr'): BidiRun[] {
  if (!text || baseDir !== 'rtl') {
    return text ? [{ text, isolateLtr: false }] : [];
  }

  const runs: BidiRun[] = [];
  let lastIndex = 0;
  LTR_RUN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = LTR_RUN_RE.exec(text)) !== null) {
    let part = match[0];
    const start = match.index;
    const trailing = part.match(TRAILING_PUNCT_RE)?.[0] ?? '';
    if (trailing) {
      part = part.slice(0, -trailing.length);
    }
    if (!part) continue;

    if (start > lastIndex) {
      runs.push({ text: text.slice(lastIndex, start), isolateLtr: false });
    }
    runs.push({ text: part, isolateLtr: true });
    lastIndex = start + part.length;
  }

  if (lastIndex < text.length) {
    runs.push({ text: text.slice(lastIndex), isolateLtr: false });
  }

  return runs;
}
