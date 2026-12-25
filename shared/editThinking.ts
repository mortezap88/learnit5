export type EditThinkingLevel = "minimal" | "low" | "medium" | "high";

export const EDIT_THINKING_LEVELS: readonly EditThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
];

export const EDIT_DECISION_MODEL = "gemini-decision-2";

export interface EditThinkingDecisionInputParams {
  instruction: string;
  targetDescription: string;
  documentMap: string;
  blockCount: number;
  mode: "selection" | "block" | "table" | "insert";
  targetType: string;
  selectedText?: string;
}

export interface EditThinkingChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities?: Record<string, number>;
}

export interface EditThinkingResolution {
  thinkingLevel: EditThinkingLevel;
  confidence: number;
  probabilities: Record<string, number>;
}

export const EDIT_THINKING_CRITERIA: Record<EditThinkingLevel, string> = {
  minimal:
    "Trivial single-spot edit requiring almost no reasoning: fixing a typo, swapping one word/number/unit/list marker, deleting a single word/line/block, updating one table cell value, or clearing the whole note.",
  low:
    "Simple localized edit affecting one spot or block: adding a single bullet, sub-bullet, or short sentence, turning one line into a callout, lightly rephrasing one line, or updating 2-3 adjacent table cells.",
  medium:
    "Moderate structural or cross-block edit: moving or folding a bullet/line into a table, adding or removing table rows/columns, renumbering or restructuring a list, polishing a subsection paragraph, or coordinating 2-4 related blocks.",
  high:
    "Complex or broad edit requiring careful multi-step reasoning: reorganizing multiple sections, converting dense prose into a comprehensive comparison table, resolving cross-references or conflicting details across the textbook, or synthesizing/rewriting a large area cleanly.",
};

export function buildEditThinkingDecisionInput(
  params: EditThinkingDecisionInputParams
): Array<{ type: "text"; text: string }> {
  const metadata = {
    mode: params.mode,
    targetType: params.targetType,
    blockCount: params.blockCount,
    targetDescription: params.targetDescription,
    selectedText: params.selectedText?.trim() || undefined,
    instruction: params.instruction.trim(),
  };

  return [
    { type: "text", text: JSON.stringify(metadata) + "\n" },
    {
      type: "text",
      text: `Document map (context only, read completely to judge scope):\n${params.documentMap}`,
    },
  ];
}

export function buildEditThinkingDecisionQuestions() {
  return {
    thinking_level: {
      type: "choice" as const,
      instructions:
        "How much reasoning (thinking_level) does the editing model need to produce the minimal JSON patch for `instruction` at `targetDescription` inside the full document map?",
      criteria: EDIT_THINKING_CRITERIA,
    },
  };
}

export function isEditThinkingLevel(value: unknown): value is EditThinkingLevel {
  return (
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high"
  );
}

/**
 * Validate the raw `answers.thinking_level` returned by `gemini-decision-2`.
 * Throws if the Decisions API omitted or returned an unexpected answer so callers
 * never silently fabricate heuristic decisions.
 */
export function resolveEditThinkingLevel(
  answers: Record<string, unknown> | undefined
): EditThinkingResolution {
  const raw = answers?.thinking_level;
  if (!raw || typeof raw !== "object") {
    throw new Error("Decision model did not return a thinking_level answer.");
  }

  const candidate = raw as Partial<EditThinkingChoiceAnswer>;
  if (candidate.type !== "choice" || !isEditThinkingLevel(candidate.choice)) {
    throw new Error(
      `Decision model returned an invalid thinking_level answer: ${JSON.stringify(raw)}`
    );
  }

  const confidence =
    typeof candidate.confidence === "number" && Number.isFinite(candidate.confidence)
      ? candidate.confidence
      : 0;

  const probabilities: Record<string, number> = {};
  if (candidate.probabilities && typeof candidate.probabilities === "object") {
    for (const [key, value] of Object.entries(candidate.probabilities)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        probabilities[key] = value;
      }
    }
  }

  return {
    thinkingLevel: candidate.choice,
    confidence,
    probabilities,
  };
}

export interface TidyThinkingDecisionInputParams {
  text: string;
  lang: "fa" | "en";
}

export const TIDY_THINKING_CRITERIA: Record<EditThinkingLevel, string> = {
  minimal:
    "Very short, simple, or already well-formatted Markdown (a few lines, one plain paragraph, or tidy bullets) needing almost no restructuring to keep verbatim.",
  low:
    "Straightforward single-section text with clear line breaks or simple bullets/steps and no tables, complex hierarchy, or messy formatting.",
  medium:
    "Moderate multi-section note with mixed headings, numbered steps, callouts, bilingual technical terms, or straightforward tabular data to format as Markdown tables.",
  high:
    "Long, dense, or heavily tangled raw text (full chapter, walls of prose, multiple or irregular comparison tables, deeply nested sub-sections, or intricate mixed Persian/English specs) requiring careful verbatim structuring without losing a single word.",
};

export function buildTidyThinkingDecisionInput(
  params: TidyThinkingDecisionInputParams
): Array<{ type: "text"; text: string }> {
  const lines = params.text.split(/\r?\n/);
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0).length;
  const hasTableHints =
    params.text.includes("|") ||
    params.text.includes("\t") ||
    /جدول|چارت|comparison|table/i.test(params.text);
  const hasListHints = /^\s*(?:[-*•]|\d+[.)]|[\u06F0-\u06F9]+[.)])\s+/m.test(
    params.text
  );

  const metadata = {
    task: "verbatim_markdown_restructure",
    lang: params.lang,
    charCount: params.text.length,
    nonEmptyLines,
    hasTableHints,
    hasListHints,
  };

  return [
    { type: "text", text: JSON.stringify(metadata) + "\n" },
    {
      type: "text",
      text: `Raw text to restructure verbatim into textbook Markdown:\n${params.text}`,
    },
  ];
}

export function buildTidyThinkingDecisionQuestions() {
  return {
    thinking_level: {
      type: "choice" as const,
      instructions:
        "How much reasoning (thinking_level) does the formatting model need to restructure this raw text into clean, verbatim textbook Markdown (preserving every word, detecting tables, headings, callouts, lists, and technical backticks)?",
      criteria: TIDY_THINKING_CRITERIA,
    },
  };
}

