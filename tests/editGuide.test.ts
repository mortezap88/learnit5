import test from "node:test";
import assert from "node:assert/strict";
import {
  TEXTBOOK_EDIT_GUIDE_SECTIONS,
  buildDocumentMapEditInstruction,
  buildWholeDocumentEditInstruction,
  postProcessEditedMarkdown,
} from "../src/utils/editGuide.ts";

test("TEXTBOOK_EDIT_GUIDE_SECTIONS covers core workflows with bilingual English and Persian examples", () => {
  const sectionIds = TEXTBOOK_EDIT_GUIDE_SECTIONS.map((s) => s.id);
  assert.deepEqual(sectionIds, ["words", "bullets", "tables", "structure"]);

  const allItems = TEXTBOOK_EDIT_GUIDE_SECTIONS.flatMap((s) => s.items);
  assert.ok(allItems.length >= 10, "expected a thorough set of editing examples");

  const ids = new Set(allItems.map((item) => item.id));
  assert.ok(ids.has("add-bullet"));
  assert.ok(ids.has("add-sub-bullet"));
  assert.ok(ids.has("fold-into-table"));
  assert.ok(ids.has("replace-value"));

  for (const item of allItems) {
    assert.ok(item.enSay.trim().length > 0, `missing enSay for ${item.id}`);
    assert.ok(item.enTo.trim().length > 0, `missing enTo for ${item.id}`);
    assert.ok(item.enPrefill.trim().length > 0, `missing enPrefill for ${item.id}`);
    assert.ok(item.faSay.trim().length > 0, `missing faSay for ${item.id}`);
    assert.ok(item.faTo.trim().length > 0, `missing faTo for ${item.id}`);
    assert.ok(item.faPrefill.trim().length > 0, `missing faPrefill for ${item.id}`);
    assert.match(item.faSay, /[\u0600-\u06FF]/, `expected Persian script in faSay for ${item.id}`);
    assert.match(item.enSay, /[A-Za-z]/, `expected Latin script in enSay for ${item.id}`);
  }
});

test("buildWholeDocumentEditInstruction includes bilingual nuance, ZWNJ, bullet/sub-bullet, table, and selection rules", () => {
  const faPrompt = buildWholeDocumentEditInstruction({
    lang: "fa",
    selectedText: "Higher (~8ms)",
  });
  assert.ok(faPrompt.includes("<<<POINTER>>>"));
  assert.ok(faPrompt.includes("ZWNJ"));
  assert.ok(faPrompt.includes("نیم‌فاصله"));
  assert.ok(faPrompt.includes("`  - sub-item`"));
  assert.ok(faPrompt.includes("Never translate the note"));
  assert.ok(faPrompt.includes('"Higher (~8ms)"'));
  assert.ok(faPrompt.includes("<<DELETE>>"));

  const enPrompt = buildWholeDocumentEditInstruction({ lang: "en" });
  assert.ok(enPrompt.includes("English"));
  assert.ok(enPrompt.includes("بولت"));
  assert.ok(enPrompt.includes("جدول"));
  assert.ok(!enPrompt.includes("Highlighted phrase:"));
});

test("buildDocumentMapEditInstruction includes bilingual patch guidance and blockCount", () => {
  const prompt = buildDocumentMapEditInstruction({ lang: "fa", blockCount: 14 });
  assert.ok(prompt.includes("14 = after last block"));
  assert.ok(prompt.includes("updateCell"));
  assert.ok(prompt.includes("replaceSelection"));
  assert.ok(prompt.includes("clearDocument"));
  assert.ok(prompt.includes("OUTPUT ONLY THE CHANGE"));
  assert.ok(prompt.includes("ZWNJ"));
  assert.ok(prompt.includes("بجای این بنویس"));
});

test("postProcessEditedMarkdown strips fences and <<<POINTER>>> safely without harming indentation", () => {
  const raw = [
    "```markdown",
    "# عنوان فصل",
    "",
    "<<<POINTER>>>",
    "- نکته اصلی",
    "  - <<<POINTER>>>زیرنکته اول",
    "",
    "| ریل | <<<POINTER>>>ولتاژ |",
    "| --- | --- |",
    "| `VSP` | `+5.5V` <<<POINTER>>> |",
    "",
    "",
    "",
    "پایان.",
    "```",
  ].join("\n");

  const cleaned = postProcessEditedMarkdown(raw);
  assert.ok(!cleaned.includes("<<<POINTER>>>"));
  assert.ok(!cleaned.startsWith("```"));
  assert.ok(cleaned.includes("  - زیرنکته اول"), "must preserve 2-space sub-bullet indentation");
  assert.ok(cleaned.includes("| ریل | ولتاژ |"));
  assert.ok(cleaned.includes("| `VSP` | `+5.5V` |"));
  assert.ok(!cleaned.includes("\n\n\n"), "must collapse 3+ blank lines");
});
