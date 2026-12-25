import test from "node:test";
import assert from "node:assert/strict";
import {
  hasRawQuestionBlock,
  parseConversationalQuestions,
  stripStreamingQuestionBlock,
} from "../shared/learnerLogic.ts";

test("parseConversationalQuestions extracts valid questions and strips clean block", () => {
  const raw = [
    "این سؤال‌ها را اضافه می‌کنم:",
    "",
    "```mnemos_questions",
    JSON.stringify([
      { prompt: "FEM چیست؟", answer: "ماژول جلویی RF است.", tags: ["rf"] },
      { prompt: "APT/VPA چه نقشی دارد؟", answer: "ولتاژ تغذیه PA را تنظیم می‌کند.", tags: ["rf", "power"] },
    ]),
    "```",
  ].join("\n");

  const parsed = parseConversationalQuestions(raw);
  assert.equal(parsed.questions.length, 2);
  assert.equal(parsed.questions[0].prompt, "FEM چیست؟");
  assert.equal(parsed.questions[1].prompt, "APT/VPA چه نقشی دارد؟");
  assert.equal(parsed.cleanText, "این سؤال‌ها را اضافه می‌کنم:");
  assert.equal(hasRawQuestionBlock(raw), true);
  assert.equal(hasRawQuestionBlock(parsed.cleanText), false);
});

test("parseConversationalQuestions recovers unclosed trailing block and partial truncated arrays", () => {
  const raw = [
    "یک سؤال دقیق‌تر دربارهٔ FEM و یک سؤال برای تفکیک نقش APT/VPA از خود سیگنال اضافه می‌کنم:",
    "```mnemos_questions",
    '[{"prompt":"FEM چیست؟","answer":"ماژول جلویی RF است.","tags":["rf"]},',
    '{"prompt":"APT/VPA چیست؟","answer":"تغذیه PA را تنظیم می‌کند.","tags":["rf"]},',
    '{"prompt":"بریده شده',
  ].join("\n");

  const parsed = parseConversationalQuestions(raw);
  assert.equal(parsed.questions.length, 2);
  assert.equal(parsed.questions[0].prompt, "FEM چیست؟");
  assert.equal(parsed.questions[1].prompt, "APT/VPA چیست؟");
  assert.ok(!parsed.cleanText.includes("mnemos_questions"));
});

test("parseConversationalQuestions handles trailing commas, raw newlines, missing commas, and alternate keys", () => {
  const raw = [
    "Here are two questions:",
    "~~~json mnemos_questions",
    `[
      {
        "question": "What does RFFE do?",
        "a": "Carries control commands
across RF front-end ICs.",
        "tags": "rf, control",
        "section": "RF Front-End",
      }
      {
        "front": "What does APT/VPA control?",
        "back": "PA supply voltage.",
        "tags": ["power"],
      },
    ]`,
    "~~~",
  ].join("\n");

  const parsed = parseConversationalQuestions(raw);
  assert.equal(parsed.questions.length, 2);
  assert.equal(parsed.questions[0].prompt, "What does RFFE do?");
  assert.equal(parsed.questions[0].section_hint, "RF Front-End");
  assert.deepEqual(parsed.questions[0].tags, ["rf", "control"]);
  assert.equal(parsed.questions[1].prompt, "What does APT/VPA control?");
  assert.equal(parsed.questions[1].answer, "PA supply voltage.");
  assert.equal(parsed.cleanText, "Here are two questions:");
});

test("parseConversationalQuestions handles single object payload and deduplicates duplicates", () => {
  const raw = [
    "Added:",
    "````mnemos_questions",
    '{"prompt":"FEM role?","answer":"RF front-end module.","tags":["rf"]}',
    "````",
  ].join("\n");

  const parsed = parseConversationalQuestions(raw);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].prompt, "FEM role?");
  assert.equal(parsed.cleanText, "Added:");
});

test("parseConversationalQuestions preserves text when block cannot be parsed while streaming helper hides it", () => {
  const broken = "Here are 2 questions:\n```mnemos_questions\nnot json at all\n```";
  const parsed = parseConversationalQuestions(broken);
  assert.equal(parsed.questions.length, 0);
  assert.ok(parsed.cleanText.includes("mnemos_questions"), "must not silently delete unparseable block");
  assert.equal(stripStreamingQuestionBlock(broken), "Here are 2 questions:");
});
