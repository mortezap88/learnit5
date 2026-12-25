export type TextDirection = "rtl" | "ltr";

const PERSIAN_ARABIC_REGEX = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_REGEX = /[A-Za-z]/g;

const PERSIAN_DIGITS = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"];

export const PERSIAN_LETTERS = [
  "الف",
  "ب",
  "پ",
  "ت",
  "ث",
  "ج",
  "چ",
  "ح",
  "خ",
  "د",
  "ذ",
  "ر",
  "ز",
  "ژ",
  "س",
  "ش",
  "ص",
  "ض",
  "ط",
  "ظ",
  "ع",
  "غ",
  "ف",
  "ق",
  "ک",
  "گ",
  "ل",
  "م",
  "ن",
  "و",
  "ه",
  "ی",
];

/**
 * Derive base reading direction from the majority script in the text.
 * Persian/Arabic script dominates -> 'rtl'; otherwise 'ltr'.
 */
export function detectDirection(text: string): TextDirection {
  const withoutTags = text.replace(/<[^>]+>/g, "");
  const persianCount = (withoutTags.match(PERSIAN_ARABIC_REGEX) ?? []).length;
  const latinCount = (withoutTags.match(LATIN_REGEX) ?? []).length;

  if (persianCount > 0 && persianCount >= latinCount) {
    return "rtl";
  }
  return "ltr";
}

/**
 * Convert ASCII digits to Persian digits when rendering RTL lists/numbers.
 */
export function toPersianDigits(value: number | string): string {
  return String(value).replace(/\d/g, (digit) => PERSIAN_DIGITS[Number(digit)] ?? digit);
}

/**
 * Convert Persian/Arabic-Indic digits back to ASCII digits for parsing.
 */
export function toAsciiDigits(value: string): string {
  return value
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
}

/**
 * Format an ordered list marker according to direction.
 */
export function formatListNumber(num: number, dir: TextDirection): string {
  return dir === "rtl" ? `${toPersianDigits(num)}.` : `${num}.`;
}

/**
 * Get the lettered subsection prefix for a 0-based index.
 */
export function getLetterLabel(index: number, dir: TextDirection): string {
  if (dir === "rtl") {
    const letter = PERSIAN_LETTERS[index % PERSIAN_LETTERS.length];
    return `${letter})`;
  }
  const code = 97 + (index % 26);
  return `${String.fromCharCode(code)})`;
}

/**
 * Regex matching a leading Persian or English lettered subsection marker.
 */
const LETTER_PREFIX_PATTERN = new RegExp(
  `^(?:${PERSIAN_LETTERS.join("|")}|[a-zA-Z])\\)\\s*`
);

export function stripLetterPrefix(text: string): string {
  return text.replace(LETTER_PREFIX_PATTERN, "");
}

export function hasLetterPrefix(text: string): boolean {
  return LETTER_PREFIX_PATTERN.test(text);
}
