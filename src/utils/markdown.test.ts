import test from "node:test";
import assert from "node:assert/strict";
import {
  changeBlockType,
  deleteTableColumn,
  deleteTableRow,
  deriveNoteTitle,
  getEffectiveFontSize,
  insertTableColumn,
  insertTableRow,
  parseMarkdown,
  parseMarkdownTableBlock,
  renderInlineMarkdownToHtml,
  serializeBlocks,
  shiftBlockIndent,
  splitTableRow,
  stepBlockSize,
} from "./markdown";

test("parseMarkdown and serializeBlocks round-trip structural ladder and tables", () => {
  const md = [
    "# فصل ۸: تصویر",
    "",
    "> **هدف این فصل:** شناخت مدار تصویر.",
    "",
    "## ۸-۱. زیرسیستم تصویر",
    "",
    "### الف) معماری مدار",
    "",
    "1. مورد اول",
    "2. مورد دوم",
    "  - زیرمورد",
    "- گلوله اصلی",
    "",
    "| ریل | ولتاژ |",
    "| --- | --- |",
    "| VSP | +5.5V |",
    "| VSN | -5.5V |",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks[0].type, "h1");
  assert.equal(blocks[1].type, "callout");
  assert.equal(blocks[2].type, "h2");
  assert.equal(blocks[3].type, "h3");
  assert.equal(blocks[4].type, "ol");
  assert.equal(blocks[5].type, "ol");
  assert.equal(blocks[6].type, "subul");
  assert.equal(blocks[7].type, "ul");
  assert.equal(blocks[8].type, "table");
  assert.equal(blocks[8].table?.rows.length, 2);

  const reserialized = serializeBlocks(blocks);
  assert.ok(reserialized.includes("| ریل | ولتاژ |"));
  assert.ok(reserialized.includes("| VSP | +5.5V |"));
});

test("shiftBlockIndent shifts horizontally only without changing type, size, or adding bullets", () => {
  const block = { id: "b-0", type: "p" as const, text: "Test line", indent: 0 };
  const shiftedRtr = shiftBlockIndent(block, "right", "ltr");
  assert.equal(shiftedRtr.indent, 1);
  assert.equal(shiftedRtr.type, "p");
  assert.equal(shiftedRtr.text, "Test line");
  assert.equal(shiftedRtr.size, undefined);

  // In RTL, ArrowLeft shifts visually left (+1 indent)
  const shiftedRtl = shiftBlockIndent(block, "left", "rtl");
  assert.equal(shiftedRtl.indent, 1);
  const backRtl = shiftBlockIndent(shiftedRtl, "right", "rtl");
  assert.equal(backRtl.indent, 0);

  // Clamped at 0..6
  assert.equal(shiftBlockIndent(block, "left", "ltr").indent, 0);
  const maxed = { ...block, indent: 6 };
  assert.equal(shiftBlockIndent(maxed, "right", "ltr").indent, 6);
});

test("stepBlockSize cycles strictly across three sizes (sm, md, lg) and persists inline span", () => {
  const p = { id: "b-0", type: "p" as const, text: "Hello", indent: 0 };
  assert.equal(getEffectiveFontSize(p), "sm");

  const mdBlock = stepBlockSize(p, "up");
  assert.equal(mdBlock.size, "md");
  assert.equal(mdBlock.type, "p");

  const lgBlock = stepBlockSize(mdBlock, "up");
  assert.equal(lgBlock.size, "lg");

  // Clamped at lg
  assert.equal(stepBlockSize(lgBlock, "up").size, "lg");

  // Serializes inline <span data-size="lg"> so it survives reload
  const serialized = serializeBlocks([lgBlock]);
  assert.equal(serialized, '<span data-size="lg">Hello</span>');

  const reparsed = parseMarkdown(serialized);
  assert.equal(reparsed[0].size, "lg");
  assert.equal(reparsed[0].text, "Hello");
});

test("indent and size spans combine and survive reload", () => {
  const block = { id: "b-0", type: "h2" as const, text: "Section", size: "lg" as const, indent: 2 };
  const serialized = serializeBlocks([block]);
  assert.equal(serialized, '## <span data-size="lg" data-indent="2">Section</span>');

  const reparsed = parseMarkdown(serialized);
  assert.equal(reparsed[0].type, "h2");
  assert.equal(reparsed[0].size, "lg");
  assert.equal(reparsed[0].indent, 2);
  assert.equal(reparsed[0].text, "Section");
});

test("changeBlockType converts ladder types cleanly", () => {
  const p = { id: "b-0", type: "p" as const, text: "معماری مدار", indent: 1 };
  const h3 = changeBlockType(p, "h3", "rtl", 1);
  assert.equal(h3.type, "h3");
  assert.equal(h3.text, "ب) معماری مدار");
  assert.equal(h3.indent, 1);

  const backToP = changeBlockType(h3, "p", "rtl");
  assert.equal(backToP.type, "p");
  assert.equal(backToP.text, "معماری مدار");
});

test("table structural mutations add and delete rows and columns cleanly", () => {
  const table = { headers: ["A", "B"], rows: [["1", "2"]] };
  const addedRow = insertTableRow(table, 1);
  assert.equal(addedRow.rows.length, 2);
  assert.deepEqual(addedRow.rows[1], ["", ""]);

  const removedRow = deleteTableRow(addedRow, 0);
  assert.equal(removedRow.rows.length, 1);

  const addedCol = insertTableColumn(table, 1);
  assert.deepEqual(addedCol.headers, ["A", "", "B"]);
  assert.deepEqual(addedCol.rows[0], ["1", "", "2"]);

  const removedCol = deleteTableColumn(addedCol, 1);
  assert.deepEqual(removedCol.headers, ["A", "B"]);
});

test("renderInlineMarkdownToHtml isolates code tokens LTR and escapes unsafe html", () => {
  const html = renderInlineMarkdownToHtml("نمایشگر `LCD` و **مهم** <script>x</script>");
  assert.ok(html.includes('<code class="matn-token" dir="ltr">LCD</code>'));
  assert.ok(html.includes("<strong>مهم</strong>"));
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("deriveNoteTitle strips markdown prefixes cleanly", () => {
  assert.equal(deriveNoteTitle("# Chapter 8: Display"), "Chapter 8: Display");
  assert.equal(deriveNoteTitle(""), "Untitled note");
});

test("parseMarkdown and serializeBlocks handle h4 subheadings and hr dividers in mixed Persian textbooks", () => {
  const md = [
    "# فصل ۹: پروتکل‌های شرایط بحرانی",
    "",
    "> **هدف این فصل:** تریاژ و نجات اضطراری.",
    "",
    "---",
    "",
    "## ۹-۲. آسیب مایعات (Liquid Damage)",
    "",
    "### پروتکل ۷ مرحله‌ای",
    "",
    "#### مرحله ۱: قطع فوری منبع انرژی",
    "",
    "کانکتور باتری را جدا کنید (`VBAT` و `VDD_MAIN`).",
    "",
    "| نوع بحران | اولین اقدام |",
    "| :--- | :--- |",
    "| **آب‌خوردگی** | قطع باتری |",
  ].join("\n");

  const blocks = parseMarkdown(md);
  assert.equal(blocks[0].type, "h1");
  assert.equal(blocks[1].type, "callout");
  assert.equal(blocks[2].type, "hr");
  assert.equal(blocks[3].type, "h2");
  assert.equal(blocks[4].type, "h3");
  assert.equal(blocks[5].type, "h4");
  assert.equal(blocks[6].type, "p");
  assert.equal(blocks[7].type, "table");

  const out = serializeBlocks(blocks);
  assert.ok(out.includes("\n---\n"));
  assert.ok(out.includes("#### مرحله ۱: قطع فوری منبع انرژی"));
  assert.ok(out.includes("| **آب‌خوردگی** | قطع باتری |"));

  const inline = renderInlineMarkdownToHtml("دمای `60°C–70°C` و **`VDD_MAIN / VPH_PWR`**");
  assert.ok(inline.includes('<code class="matn-token" dir="ltr">60°C–70°C</code>'));
  assert.ok(inline.includes('<strong><code class="matn-token" dir="ltr">VDD_MAIN / VPH_PWR</code></strong>'));
});

test("parseMarkdownTableBlock handles compact Persian chat tables with no preceding blank line", () => {
  const lines = [
    "تا الان فقط نیمه‌ی اول بخش ۸-۱ پوشش داده شده:",
    "| سوال | چی رو پوشش می‌ده |",
    "|---|---|",
    "| Q#22 | تفکیک «تصویر» از «نور پس‌زمینه» قبل از باز کردن گوشی |",
    "| Q#15 | وظیفه و ولتاژهای مدار تغذیه تصویر و لمس ( `±5V` , `1.8V` ) |",
    "| Q#19 | علت شماره یک سوختن مدار نور |",
    "چیزی که با سوال ساپورت نشده (خالی):",
  ];

  // Prose line is not a table
  assert.equal(parseMarkdownTableBlock(lines, 0), null);

  // Immediately following header + compact |---|---| parses cleanly
  const tbl = parseMarkdownTableBlock(lines, 1);
  assert.ok(tbl);
  assert.deepEqual(tbl.headers, ["سوال", "چی رو پوشش می‌ده"]);
  assert.deepEqual(tbl.alignments, ["start", "start"]);
  assert.equal(tbl.rows.length, 3);
  assert.equal(tbl.rows[0][0], "Q#22");
  assert.equal(tbl.rows[1][1], "وظیفه و ولتاژهای مدار تغذیه تصویر و لمس ( `±5V` , `1.8V` )");
  // Stops right at the non-table line following the last row
  assert.equal(tbl.nextIndex, 6);
});

test("parseMarkdownTableBlock handles alignments, escaped pipes, and rejects bare hr or mismatched columns", () => {
  const aligned = [
    "| Col A | Col B | Col C |",
    "| :--- | :---: | ---: |",
    "| a \\| b | c | d |",
  ];
  const parsed = parseMarkdownTableBlock(aligned, 0);
  assert.ok(parsed);
  assert.deepEqual(parsed.alignments, ["start", "center", "end"]);
  assert.deepEqual(parsed.rows[0], ["a | b", "c", "d"]);
  assert.deepEqual(splitTableRow("| a \\| b | c |"), ["a | b", "c"]);

  // Bare horizontal rule after a pipe-containing line must not match as a table
  assert.equal(parseMarkdownTableBlock(["| foo | bar |", "---"], 0), null);
  // Column count mismatch between header and separator must not match
  assert.equal(parseMarkdownTableBlock(["| A | B |", "|---|---|---|", "| 1 | 2 |"], 0), null);
});

