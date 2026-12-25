import test from "node:test";
import assert from "node:assert/strict";
import {
  EDIT_DECISION_MODEL,
  EDIT_THINKING_CRITERIA,
  EDIT_THINKING_LEVELS,
  TIDY_THINKING_CRITERIA,
  buildEditThinkingDecisionInput,
  buildEditThinkingDecisionQuestions,
  buildTidyThinkingDecisionInput,
  buildTidyThinkingDecisionQuestions,
  isEditThinkingLevel,
  resolveEditThinkingLevel,
} from "../shared/editThinking.ts";

test("EDIT_DECISION_MODEL uses gemini-decision-2 and defines all four supported thinking levels", () => {
  assert.equal(EDIT_DECISION_MODEL, "gemini-decision-2");
  assert.deepEqual([...EDIT_THINKING_LEVELS], ["minimal", "low", "medium", "high"]);
  for (const level of EDIT_THINKING_LEVELS) {
    assert.ok(EDIT_THINKING_CRITERIA[level].trim().length > 20);
  }
});

test("buildEditThinkingDecisionInput serializes edit metadata cleanly as text blocks with full document map", () => {
  const input = buildEditThinkingDecisionInput({
    instruction: "change 8ms to 12ms",
    targetDescription: 'Block 1 (table). Clicked cell row 0, col 1.',
    documentMap: "[block 0] (h1): Caching\n\n[block 1] (table: 1 rows x 2 cols)",
    blockCount: 2,
    mode: "table",
    targetType: "table",
    selectedText: "8ms",
  });

  assert.equal(input.length, 2);
  assert.equal(input[0].type, "text");
  assert.equal(input[1].type, "text");
  const parsedMeta = JSON.parse(input[0].text.trim());
  assert.equal(parsedMeta.instruction, "change 8ms to 12ms");
  assert.equal(parsedMeta.mode, "table");
  assert.equal(parsedMeta.blockCount, 2);
  assert.equal(parsedMeta.selectedText, "8ms");
  assert.ok(input[1].text.includes("[block 1] (table: 1 rows x 2 cols)"));
});

test("buildEditThinkingDecisionQuestions emits a single choice question with all thinking levels", () => {
  const questions = buildEditThinkingDecisionQuestions();
  assert.equal(questions.thinking_level.type, "choice");
  assert.ok(questions.thinking_level.instructions.includes("thinking_level"));
  assert.deepEqual(
    Object.keys(questions.thinking_level.criteria).sort(),
    ["high", "low", "medium", "minimal"]
  );
});

test("resolveEditThinkingLevel validates Decision 2 choice responses and rejects invalid payloads", () => {
  assert.equal(isEditThinkingLevel("minimal"), true);
  assert.equal(isEditThinkingLevel("low"), true);
  assert.equal(isEditThinkingLevel("medium"), true);
  assert.equal(isEditThinkingLevel("high"), true);
  assert.equal(isEditThinkingLevel("xhigh"), false);
  assert.equal(isEditThinkingLevel("HIGH"), false);

  const ok = resolveEditThinkingLevel({
    thinking_level: {
      type: "choice",
      choice: "minimal",
      confidence: 0.94,
      probabilities: { minimal: 0.94, low: 0.05, medium: 0.01, high: 0 },
    },
  });
  assert.deepEqual(ok, {
    thinkingLevel: "minimal",
    confidence: 0.94,
    probabilities: { minimal: 0.94, low: 0.05, medium: 0.01, high: 0 },
  });

  assert.throws(() => resolveEditThinkingLevel(undefined));
  assert.throws(() => resolveEditThinkingLevel({}));
  assert.throws(() =>
    resolveEditThinkingLevel({
      thinking_level: { type: "noul", noul: 0.8, confidence: 0.8 },
    })
  );
  assert.throws(() =>
    resolveEditThinkingLevel({
      thinking_level: { type: "choice", choice: "xhigh", confidence: 0.9 },
    })
  );
});

test("buildTidyThinkingDecisionInput summarizes structure hints and attaches full raw text", () => {
  const sample = "فصل ۸: تصویر\n- بررسی LCM_RST\n| ریل | ولتاژ |\n| VSP | +5.5V |";
  const input = buildTidyThinkingDecisionInput({ text: sample, lang: "fa" });
  assert.equal(input.length, 2);
  assert.equal(input[0].type, "text");
  assert.equal(input[1].type, "text");

  const meta = JSON.parse(input[0].text.trim());
  assert.equal(meta.task, "verbatim_markdown_restructure");
  assert.equal(meta.lang, "fa");
  assert.equal(meta.charCount, sample.length);
  assert.equal(meta.nonEmptyLines, 4);
  assert.equal(meta.hasTableHints, true);
  assert.equal(meta.hasListHints, true);
  assert.ok(input[1].text.includes(sample));
});

test("buildTidyThinkingDecisionQuestions defines all four thinking levels", () => {
  const questions = buildTidyThinkingDecisionQuestions();
  assert.equal(questions.thinking_level.type, "choice");
  assert.deepEqual(
    Object.keys(questions.thinking_level.criteria).sort(),
    ["high", "low", "medium", "minimal"]
  );
  for (const level of EDIT_THINKING_LEVELS) {
    assert.ok(TIDY_THINKING_CRITERIA[level].trim().length > 20);
  }
});
