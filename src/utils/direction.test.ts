import test from "node:test";
import assert from "node:assert/strict";
import {
  detectDirection,
  formatListNumber,
  getLetterLabel,
  hasLetterPrefix,
  stripLetterPrefix,
  toAsciiDigits,
  toPersianDigits,
} from "./direction";

test("detectDirection derives rtl from majority Persian text with Latin terms", () => {
  const sample = "در گوشی‌هایی که نمایشگر LCD دارند اگر مسیر MIPI سالم باشد نور پس‌زمینه بررسی می‌شود";
  assert.equal(detectDirection(sample), "rtl");
});

test("detectDirection derives ltr from majority English text", () => {
  const sample = "Read-Through caches fetch directly from PostgreSQL on every cache miss.";
  assert.equal(detectDirection(sample), "ltr");
});

test("detectDirection strips html spans before counting majority script", () => {
  const sample = '<span data-size="lg" data-indent="2">سلام دنیا</span>';
  assert.equal(detectDirection(sample), "rtl");
});

test("Persian digits and ordered list numbering work correctly", () => {
  assert.equal(toPersianDigits(1234567890), "۱۲۳۴۵۶۷۸۹۰");
  assert.equal(toAsciiDigits("۱۲۳۴۵۶۷۸۹۰"), "1234567890");
  assert.equal(formatListNumber(2, "rtl"), "۲.");
  assert.equal(formatListNumber(2, "ltr"), "2.");
});

test("lettered subsection labels follow Persian and English ladders", () => {
  assert.equal(getLetterLabel(0, "rtl"), "الف)");
  assert.equal(getLetterLabel(1, "rtl"), "ب)");
  assert.equal(getLetterLabel(2, "rtl"), "پ)");
  assert.equal(getLetterLabel(0, "ltr"), "a)");
  assert.equal(getLetterLabel(1, "ltr"), "b)");
  assert.equal(hasLetterPrefix("الف) معماری مدار"), true);
  assert.equal(stripLetterPrefix("الف) معماری مدار"), "معماری مدار");
  assert.equal(stripLetterPrefix("b) Write Policy"), "Write Policy");
});
