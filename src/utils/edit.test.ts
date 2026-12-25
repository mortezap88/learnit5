import test from "node:test";
import assert from "node:assert/strict";
import {
  applyBlockEdit,
  applyEditOps,
  applyRawRangeEdit,
  buildEditContext,
  buildEditDocumentMap,
  buildPointedDocument,
  computeAreaBounds,
  DELETE_TOKEN,
  extractWordAndPhraseAtOffset,
  mapPlainOffsetToMarkdownOffset,
  mergeBlockWithPrevious,
  normalizeEditResponse,
  POINTER_MARKER,
  sanitizeEditOps,
  splitBlockAtOffset,
  stripPointerMarker,
} from "./edit";
import { parseMarkdown } from "./markdown";

test("normalizeEditResponse detects DELETE_TOKEN and strips markdown fences", () => {
  assert.deepEqual(normalizeEditResponse(DELETE_TOKEN), { text: "", deleted: true });
  assert.deepEqual(normalizeEditResponse("```markdown\n# Hello\n```"), {
    text: "# Hello",
    deleted: false,
  });
});

test("applyBlockEdit replaces highlighted substring inline and preserves block type and indent", () => {
  const md = '## <span data-indent="1">Overview of LCD Panels</span>';
  const next = applyBlockEdit(md, 0, "LCD Panels", { text: "OLED & LCD Displays", deleted: false });
  assert.equal(next, '## <span data-indent="1">Overview of OLED & LCD Displays</span>');
});

test("applyBlockEdit deletes highlighted substring or whole block", () => {
  const md = "First sentence. Remove this part.\n\nSecond paragraph.";
  const trimmed = applyBlockEdit(md, 0, "Remove this part.", { text: "", deleted: true });
  assert.equal(trimmed, "First sentence.\n\nSecond paragraph.");

  const wholeDeleted = applyBlockEdit(md, 0, "", { text: "", deleted: true });
  assert.equal(wholeDeleted, "Second paragraph.");
});

test("applyBlockEdit splices multi-block additions such as tables and callouts cleanly", () => {
  const md = "# Title\n\nIntro paragraph.";
  const addition = "Intro paragraph.\n\n> **Note:** Keep voltage at `1.8V`.";
  const next = applyBlockEdit(md, 1, "", { text: addition, deleted: false });
  assert.ok(next.includes("> **Note:** Keep voltage at `1.8V`."));
  assert.ok(next.includes("# Title"));
});

test("applyRawRangeEdit replaces and deletes character ranges cleanly", () => {
  const md = "alpha beta gamma";
  assert.equal(applyRawRangeEdit(md, 6, 10, { text: "BETA", deleted: false }), "alpha BETA gamma");
  assert.equal(applyRawRangeEdit(md, 6, 11, { text: "", deleted: true }), "alpha gamma");
});

test("buildEditContext captures neighboring blocks and table cell coordinates", () => {
  const md = [
    "# Title",
    "",
    "Intro line.",
    "",
    "| Rail | Voltage |",
    "| --- | --- |",
    "| VSP | +5.5V |",
    "| VSN | -5.5V |",
    "",
    "Closing note.",
  ].join("\n");

  const tableCtx = buildEditContext(md, {
    kind: "table",
    blockIndex: 2,
    tableCell: { section: "body", rowIndex: 1, colIndex: 1 },
  });
  assert.equal(tableCtx.mode, "table");
  assert.equal(tableCtx.label, "Title");
  assert.equal(tableCtx.preview, "4 blocks");
  assert.equal(tableCtx.area?.startIndex, 0);
  assert.equal(tableCtx.area?.endIndex, 3);
  assert.equal(tableCtx.tableMeta?.header, "Voltage");
  assert.ok(tableCtx.targetMarkdown.includes("| VSN | -5.5V |"));

  const insertCtx = buildEditContext(md, { kind: "insert", insertAtIndex: 4 });
  assert.equal(insertCtx.mode, "insert");
  assert.equal(insertCtx.label, "Title");
  assert.ok(insertCtx.beforeContext.includes("Closing note."));
});

test("applyBlockEdit supports insert mode and table cell fallback/deletion", () => {
  const md = [
    "# Title",
    "",
    "| Rail | Voltage |",
    "| --- | --- |",
    "| VSP | +5.5V |",
  ].join("\n");

  const inserted = applyBlockEdit(
    md,
    0,
    "",
    { text: "Summary line.", deleted: false },
    { mode: "insert", insertAtIndex: 2 }
  );
  assert.ok(inserted.endsWith("Summary line."));
  assert.ok(inserted.includes("| VSP | +5.5V |"));

  const updatedCell = applyBlockEdit(
    md,
    1,
    "",
    { text: "+5.0V", deleted: false },
    {
      mode: "table",
      tableMeta: {
        section: "body",
        rowIndex: 0,
        colIndex: 1,
        header: "Voltage",
        cellValue: "+5.5V",
        rowCount: 1,
        colCount: 2,
      },
    }
  );
  assert.ok(updatedCell.includes("| VSP | +5.0V |"));

  const deletedTable = applyBlockEdit(md, 1, "", { text: "", deleted: true }, { mode: "table" });
  assert.equal(deletedTable.trim(), "# Title");
});

test("splitBlockAtOffset splits paragraphs and bullets naturally and exits empty list items", () => {
  const blocks = parseMarkdown("Hello world\n\n- First item");

  const splitPara = splitBlockAtOffset(blocks, 0, "Hello world", 5);
  assert.equal(splitPara.blocks.length, 3);
  assert.equal(splitPara.blocks[0].text, "Hello");
  assert.equal(splitPara.blocks[1].type, "p");
  assert.equal(splitPara.blocks[1].text, " world");
  assert.equal(splitPara.nextFocusIndex, 1);
  assert.equal(splitPara.nextCaretOffset, 0);

  const splitBullet = splitBlockAtOffset(blocks, 1, "First item", 5);
  assert.equal(splitBullet.blocks[2].type, "ul");
  assert.equal(splitBullet.blocks[2].text, " item");

  const exitEmptyBullet = splitBlockAtOffset(blocks, 1, "", 0);
  assert.equal(exitEmptyBullet.blocks[1].type, "p");
  assert.equal(exitEmptyBullet.blocks.length, 2);
});

test("mergeBlockWithPrevious unwraps headings/lists and merges paragraphs into previous block", () => {
  const blocks = parseMarkdown("# Heading\n\nFirst line.\n\nSecond line.");

  const unwrapped = mergeBlockWithPrevious(blocks, 0, "Heading");
  assert.ok(unwrapped);
  assert.equal(unwrapped.blocks[0].type, "p");
  assert.equal(unwrapped.blocks[0].text, "Heading");
  assert.equal(unwrapped.nextCaretOffset, 0);

  const merged = mergeBlockWithPrevious(blocks, 2, "Second line.");
  assert.ok(merged);
  assert.equal(merged.blocks.length, 2);
  assert.equal(merged.blocks[1].text, "First line.Second line.");
  assert.equal(merged.nextFocusIndex, 1);
  assert.equal(merged.nextCaretOffset, "First line.".length);
});

test("buildEditDocumentMap marks clicked bullet, heading, or table cell with 0-based coordinates", () => {
  const md = [
    "### b) Write Policy Comparison",
    "",
    "| Strategy | Write Latency | Consistency Risk | Best Fit |",
    "| --- | --- | --- | --- |",
    "| Write-Through | Higher (~8ms) | Very low | Financial ledgers & inventory |",
    "| Write-Back (Behind) | Lowest (~0.6ms) | Data loss on crash | Analytics counters & logs |",
    "| Write-Around | Moderate | Stale reads until TTL | Write-heavy archival streams |",
    "",
    "- Always pair cache keys with bounded TTLs and jittered expiration to prevent synchronized thundering-herd spikes.",
  ].join("\n");

  const bulletMap = buildEditDocumentMap(md, {
    mode: "block",
    targetType: "ul",
    blockIndex: 2,
    targetMarkdown:
      "Always pair cache keys with bounded TTLs and jittered expiration to prevent synchronized thundering-herd spikes.",
  });
  assert.equal(bulletMap.blockCount, 3);
  assert.ok(bulletMap.documentMap.includes("[block 1] (table: 3 rows x 4 cols)"));
  assert.ok(bulletMap.documentMap.includes("[block 2] (ul)  <<< USER RIGHT-CLICKED HERE"));
  assert.ok(bulletMap.documentMap.includes('[col 1] "Higher (~8ms)"'));

  const cellMap = buildEditDocumentMap(md, {
    mode: "table",
    targetType: "table",
    blockIndex: 1,
    targetMarkdown: "",
    tableMeta: {
      section: "body",
      rowIndex: 0,
      colIndex: 1,
      header: "Write Latency",
      cellValue: "Higher (~8ms)",
      rowCount: 3,
      colCount: 4,
    },
  });
  assert.ok(cellMap.documentMap.includes('[col 1] "Higher (~8ms)" <CLICKED>'));
  assert.ok(cellMap.targetDescription.includes("row 0, col 1"));
});

test("applyEditOps handles cross-block bullet-to-table move and cell updates regardless of op order", () => {
  const md = [
    "### b) Write Policy Comparison",
    "",
    "| Strategy | Write Latency | Consistency Risk | Best Fit |",
    "| --- | --- | --- | --- |",
    "| Write-Through | Higher (~8ms) | Very low | Financial ledgers & inventory |",
    "| Write-Back (Behind) | Lowest (~0.6ms) | Data loss on crash | Analytics counters & logs |",
    "| Write-Around | Moderate | Stale reads until TTL | Write-heavy archival streams |",
    "",
    "- Always pair cache keys with bounded TTLs and jittered expiration to prevent synchronized thundering-herd spikes.",
  ].join("\n");

  // Single cell tweak ("instead of having higher make it lower" & "change the number of the first one")
  const cellUpdated = applyEditOps(md, [
    { op: "updateCell", blockIndex: 1, section: "body", rowIndex: 0, colIndex: 1, value: "Lower (~2ms)" },
  ]);
  assert.ok(cellUpdated.includes("| Write-Through | Lower (~2ms) | Very low | Financial ledgers & inventory |"));
  assert.ok(cellUpdated.includes("| Write-Back (Behind) | Lowest (~0.6ms) |"));
  assert.ok(cellUpdated.includes("Always pair cache keys with bounded TTLs"));

  // Cross-block: delete bullet [2] listed BEFORE replacing table [1] -> original indices stay exact
  const updatedTable = [
    "| Strategy | Write Latency | Consistency Risk | Best Fit |",
    "| --- | --- | --- | --- |",
    "| Write-Through | Higher (~8ms) | Very low | Financial ledgers & inventory |",
    "| Write-Back (Behind) | Lowest (~0.6ms) | Data loss on crash | Analytics counters & logs |",
    "| Write-Around | Moderate | Stale reads until TTL | Write-heavy archival streams |",
    "| Bounded TTLs | Jittered expiration | Prevents thundering-herd spikes | Cache key hygiene |",
  ].join("\n");

  const movedIntoChart = applyEditOps(md, [
    { op: "deleteBlock", blockIndex: 2 },
    { op: "replaceBlock", blockIndex: 1, markdown: updatedTable },
  ]);
  assert.ok(movedIntoChart.includes("| Bounded TTLs | Jittered expiration |"));
  assert.ok(!movedIntoChart.includes("- Always pair cache keys"));
  assert.ok(movedIntoChart.startsWith("### b) Write Policy Comparison"));
});

test("applyEditOps supports insertAt, replaceSelection, multi-cell updates, and drops invalid ops", () => {
  const md = [
    "# Notes",
    "",
    '<span data-indent="2" data-size="md">Latency is higher here.</span>',
    "",
    "| Strategy | Latency |",
    "| --- | --- |",
    "| A | 8ms |",
    "| B | 2ms |",
  ].join("\n");

  assert.equal(
    sanitizeEditOps(
      [
        { op: "deleteBlock", blockIndex: 99 },
        { op: "updateCell", blockIndex: -1, section: "body", rowIndex: 0, colIndex: 0, value: "x" },
        { op: "insertAt", index: 1, markdown: "" },
        { op: "deleteBlock", blockIndex: 0 },
      ],
      3
    ).length,
    1
  );

  const patched = applyEditOps(md, [
    { op: "replaceSelection", blockIndex: 1, oldText: "higher", newText: "lower" },
    { op: "updateCell", blockIndex: 2, section: "body", rowIndex: 0, colIndex: 1, value: "12ms" },
    { op: "updateCell", blockIndex: 2, section: "body", rowIndex: 1, colIndex: 1, value: "0.5ms" },
    { op: "insertAt", index: 3, markdown: "> **Note:** Measured under burst load." },
  ]);
  assert.ok(patched.includes('<span data-size="md" data-indent="2">Latency is lower here.</span>'));
  assert.ok(patched.includes("| A | 12ms |"));
  assert.ok(patched.includes("| B | 0.5ms |"));
  assert.ok(patched.endsWith("> **Note:** Measured under burst load."));
});

test("computeAreaBounds groups subsection heading, table, and bullet into one natural area", () => {
  const md = [
    "# Chapter 4",
    "",
    "> Goal: Learn caching.",
    "",
    "## 1. Patterns",
    "",
    "### a) Read-Through",
    "",
    "- Fast reads.",
    "",
    "### b) Write Policy Comparison",
    "",
    "| Strategy | Latency |",
    "| --- | --- |",
    "| Write-Through | Higher (~8ms) |",
    "",
    "- Always pair cache keys with TTLs.",
  ].join("\n");

  const blocks = parseMarkdown(md);
  // Clicking heading [5], table [6], or bullet [7] all resolve to the same area [5..7].
  for (const idx of [5, 6, 7]) {
    const area = computeAreaBounds(blocks, idx);
    assert.equal(area.startIndex, 5);
    assert.equal(area.endIndex, 7);
    assert.equal(area.label, "b) Write Policy Comparison");
    assert.equal(area.blockCount, 3);
  }

  // Clicking title [0] or goal callout [1] resolves to [0..1] (stops before ## 1.).
  assert.deepEqual(
    { start: computeAreaBounds(blocks, 0).startIndex, end: computeAreaBounds(blocks, 0).endIndex },
    { start: 0, end: 1 }
  );

  // Document map wraps the active area clearly.
  const map = buildEditDocumentMap(md, {
    mode: "block",
    targetType: "ul",
    blockIndex: 7,
    targetMarkdown: "Always pair cache keys with TTLs.",
  });
  assert.ok(map.documentMap.includes('=== <<< ACTIVE AREA START (blocks 5..7: "b) Write Policy Comparison") >>> ==='));
  assert.ok(map.documentMap.includes("=== <<< ACTIVE AREA END >>> ==="));
});

test("extractWordAndPhraseAtOffset handles Persian and English words accurately", () => {
  const en = "Write-Through has Higher (~8ms) latency.";
  const enRes = extractWordAndPhraseAtOffset(en, en.indexOf("Higher") + 2);
  assert.equal(enRes.word, "Higher");
  assert.ok(enRes.phrase.includes("Higher"));

  const fa = "بدون سردرگمی به سراغ مدار همان زیرسیستم بروید.";
  const faRes = extractWordAndPhraseAtOffset(fa, fa.indexOf("سردرگمی") + 3);
  assert.equal(faRes.word, "سردرگمی");
});

test("buildPointedDocument embeds POINTER_MARKER in full document for blocks, cells, and empty space", () => {
  const md = [
    "### b) Write Policy Comparison",
    "",
    "| Strategy | Write Latency |",
    "| --- | --- |",
    "| Write-Through | Higher (~8ms) |",
    "",
    "- Always pair cache keys with bounded TTLs.",
  ].join("\n");

  const cellPoint = buildPointedDocument(md, {
    kind: "table",
    blockIndex: 1,
    tableCell: { section: "body", rowIndex: 0, colIndex: 1 },
  });
  assert.ok(cellPoint.pointedMarkdown.includes(`| Write-Through | ${POINTER_MARKER}Higher (~8ms) |`));
  assert.ok(cellPoint.pointedMarkdown.includes("### b) Write Policy Comparison"));
  assert.ok(cellPoint.pointedMarkdown.includes("Always pair cache keys"));
  assert.equal(stripPointerMarker(cellPoint.pointedMarkdown), md);

  const bulletPoint = buildPointedDocument(md, {
    kind: "block",
    blockIndex: 2,
    charOffset: 12,
  });
  assert.ok(bulletPoint.pointedMarkdown.includes(POINTER_MARKER));
  assert.ok(bulletPoint.pointerSummary.includes("cache"));
  assert.equal(stripPointerMarker(bulletPoint.pointedMarkdown), md);

  const insertPoint = buildPointedDocument(md, {
    kind: "insert",
    insertAtIndex: 3,
  });
  assert.ok(insertPoint.pointedMarkdown.endsWith(POINTER_MARKER));
  assert.equal(stripPointerMarker(insertPoint.pointedMarkdown), md);
});

test("mapPlainOffsetToMarkdownOffset aligns DOM plain offsets with raw Markdown past bold, italic, and code", () => {
  const faMd =
    "**هدف این فصل:** در فصل هفتم گوشی را روشن کردیم اما **یکی از قابلیت‌هایش** کار نمی‌کند، بدون سردرگمی به سراغ مدار بروید.";
  const faPlain = faMd.replace(/\*\*/g, "");
  const plainClickIdx = faPlain.indexOf("سردرگمی") + 3;
  const mdIdx = mapPlainOffsetToMarkdownOffset(faMd, plainClickIdx);
  assert.equal(extractWordAndPhraseAtOffset(faMd, mdIdx).word, "سردرگمی");

  const enMd = "Use `MIPI` and *fast* **cache** invalidation.";
  const enPlain = "Use MIPI and fast cache invalidation.";
  const enClickIdx = enPlain.indexOf("invalidation") + 2;
  const enMdIdx = mapPlainOffsetToMarkdownOffset(enMd, enClickIdx);
  assert.equal(extractWordAndPhraseAtOffset(enMd, enMdIdx).word, "invalidation");
});

test("buildPointedDocument handles list markers, word-boundary snapping, and insert above/below context", () => {
  const md = [
    "نکته مهم تعمیراتی: بررسی دقیق مسیر.",
    "",
    "3. **خطوط کنترلی و ریست:** بررسی سیگنال `LCM_RST`.",
    "",
    "- بدون سردرگمی به سراغ مدار بروید.",
  ].join("\n");

  // Right-click directly on list marker "۳."
  const markerPoint = buildPointedDocument(md, {
    kind: "block",
    blockIndex: 1,
    markerLabel: "۳.",
  });
  assert.ok(markerPoint.pointedMarkdown.includes(`${POINTER_MARKER}3. **خطوط کنترلی`));
  assert.ok(markerPoint.pointerSummary.includes('list number "۳."'));
  assert.equal(stripPointerMarker(markerPoint.pointedMarkdown), md);

  // Clicking in the middle of "سردرگمی" snaps <<<POINTER>>> BEFORE the word, never inside it.
  const bulletText = "بدون سردرگمی به سراغ مدار بروید.";
  const midWordOffset = bulletText.indexOf("سردرگمی") + 3;
  const wordPoint = buildPointedDocument(md, {
    kind: "block",
    blockIndex: 2,
    charOffset: midWordOffset,
  });
  assert.ok(wordPoint.pointedMarkdown.includes(`${POINTER_MARKER}سردرگمی`));
  assert.ok(!wordPoint.pointedMarkdown.includes(`سرد${POINTER_MARKER}رگمی`));
  assert.equal(stripPointerMarker(wordPoint.pointedMarkdown), md);

  // Empty space between block 0 and block 1 describes both above and below.
  const gapPoint = buildPointedDocument(md, {
    kind: "insert",
    insertAtIndex: 1,
  });
  assert.ok(gapPoint.pointerSummary.includes("(above)"));
  assert.ok(gapPoint.pointerSummary.includes("(below)"));
  assert.equal(stripPointerMarker(gapPoint.pointedMarkdown), md);
});

test("buildEditDocumentMap fullDocument keeps notes beyond 22k chars intact and attaches word/marker/selection hints", () => {
  const longParagraph = "Signal integrity check across PP_VDD_MAIN and LCM_RST lines. ".repeat(12);
  const blocks = Array.from({ length: 40 }, (_, i) => `Section paragraph ${i}: ${longParagraph}`);
  const largeMd = ["# Master Reference", ...blocks].join("\n\n");
  assert.ok(largeMd.length > 26_000, "fixture must exceed default 22k map cap");

  const truncatedMap = buildEditDocumentMap(largeMd, {
    mode: "block",
    targetType: "p",
    blockIndex: 1,
    targetMarkdown: blocks[0],
  });
  assert.equal(truncatedMap.truncated, true);

  const fullMap = buildEditDocumentMap(
    largeMd,
    {
      mode: "block",
      targetType: "p",
      blockIndex: 1,
      targetMarkdown: blocks[0],
    },
    {
      fullDocument: true,
      clickedWord: "PP_VDD_MAIN",
    }
  );
  assert.equal(fullMap.truncated, false);
  assert.equal(fullMap.blockCount, 41);
  assert.ok(fullMap.documentMap.includes("[block 40]"));
  assert.ok(fullMap.targetDescription.includes('Clicked directly on word "PP_VDD_MAIN"'));

  const markerMap = buildEditDocumentMap(
    "1. First step\n\n2. Second step",
    {
      mode: "block",
      targetType: "ol",
      blockIndex: 1,
      targetMarkdown: "Second step",
    },
    {
      fullDocument: true,
      markerLabel: "2.",
    }
  );
  assert.ok(markerMap.targetDescription.includes('Clicked directly on list marker "2."'));

  const selectionMap = buildEditDocumentMap(
    "Keep latency under 8ms always.",
    {
      mode: "selection",
      targetType: "p",
      blockIndex: 0,
      targetMarkdown: "8ms",
    },
    {
      fullDocument: true,
      selectedText: "8ms",
    }
  );
  assert.ok(selectionMap.targetDescription.includes('Highlighted phrase: "8ms"'));
});

test("applyEditOps deletes a single substring and inserts into an empty note cleanly", () => {
  const md = "# Overview\n\nRemove only this phrase from the line.\n\nKeep this untouched.";
  const deletedPhrase = applyEditOps(md, [
    { op: "replaceSelection", blockIndex: 1, oldText: "only this phrase", newText: "" },
  ]);
  assert.equal(deletedPhrase, "# Overview\n\nRemove from the line.\n\nKeep this untouched.");

  const insertedEmpty = applyEditOps("", [
    { op: "insertAt", index: 0, markdown: "# Fresh Note\n\nFirst bullet." },
  ]);
  assert.equal(insertedEmpty, "# Fresh Note\n\nFirst bullet.");
});
