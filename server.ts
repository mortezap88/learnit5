import express from "express";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import { createServer as createViteServer } from "vite";
import { registerChatChatRoutes } from "./server/chatchatRoutes.ts";
import {
  callFarsiRouterText,
  callFarsiRouterTextStream,
  parseJsonFromModelText,
} from "./server/farsirouter.ts";
import { loadStore } from "./server/store.ts";
import {
  getModelDisplayLabel,
  normalizeChatModelId,
} from "./shared/learnerLogic.ts";
import { LIVE_STT_MODEL, attachLiveSttWebSocketServer } from "./server/sttLive.ts";
import { buildDocumentMapEditInstruction } from "./src/utils/editGuide.ts";
import { buildEditDocumentMap, stripPointerMarker } from "./src/utils/edit.ts";
import {
  EDIT_DECISION_MODEL,
  type EditThinkingLevel,
  buildEditThinkingDecisionInput,
  buildEditThinkingDecisionQuestions,
  buildTidyThinkingDecisionInput,
  buildTidyThinkingDecisionQuestions,
  isEditThinkingLevel,
  resolveEditThinkingLevel,
} from "./shared/editThinking.ts";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function resolveUniversalTttModel(requested?: unknown): {
  modelId: string;
  modelLabel: string;
} {
  const storeModel = loadStore().settings.selected_model;
  const raw = typeof requested === "string" && requested.trim() ? requested : storeModel;
  const modelId = normalizeChatModelId(raw);
  return { modelId, modelLabel: getModelDisplayLabel(modelId) };
}

function hasFarsiRouterApiKey(): boolean {
  const key = process.env.FARSIROUTER_API_KEY?.trim();
  return Boolean(key && key !== "MY_FARSIROUTER_API_KEY");
}

const STREAM_FIRST_TOKEN_TIMEOUT_MS = 18000;
const STREAM_IDLE_STALL_TIMEOUT_MS = 12000;
const SYNC_MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 1000;
const MAX_INPUT_CHARS = 180_000;

interface DiagnosticEntry {
  attempt: number;
  mode: "stream" | "sync";
  phase: "start" | "chunk" | "stall" | "error" | "backoff" | "complete";
  elapsedMs: number;
  chars: number;
  message: string;
  timestamp: string;
}

function readApiKey(): string | undefined {
  const envKey = process.env.GEMINI_API_KEY?.trim();
  if (envKey && envKey !== "MY_GEMINI_API_KEY") {
    return envKey;
  }
  const keyFilePath = path.resolve(__dirname, "gemini.key");
  try {
    if (fs.existsSync(keyFilePath)) {
      const fileKey = fs.readFileSync(keyFilePath, "utf8").trim();
      if (fileKey && !fileKey.startsWith("#")) {
        return fileKey;
      }
    }
  } catch {
    // Ignore unreadable local key file and fall through cleanly.
  }
  return undefined;
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = readApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

function getDecisionsAiClient(): GoogleGenAI | null {
  const apiKey = readApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

function detectMajorityScript(text: string): "fa" | "en" {
  const persianMatches = text.match(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g);
  const latinMatches = text.match(/[A-Za-z]/g);
  const persianCount = persianMatches ? persianMatches.length : 0;
  const latinCount = latinMatches ? latinMatches.length : 0;
  if (persianCount > 0 && persianCount >= latinCount) {
    return "fa";
  }
  return "en";
}

function buildSystemInstruction(lang: "fa" | "en"): string {
  const languageRules =
    lang === "fa"
      ? `Language & Script Rules:
- Write strictly in Persian (Farsi) matching the source note's language.
- Keep ALL Latin technical terms, protocols, library names, acronyms, units, formulas, and code identifiers untranslated in Latin script inside the Persian prose (e.g. HTTP/3, TLS 1.3, QUIC, TCP, O(n log n), GPU, API).
- Use Persian lettered subsection labels in exact Persian alphabetical order: ### الف) عنوان, ### ب) عنوان, ### پ) عنوان, ### ت) عنوان, ...
- Use standard Arabic/Western numerals in inline values or preserve exact original digits; for numbered section headings use Persian digits if appropriate or standard digits (e.g. ## ۱. عنوان or ## 1. عنوان). Keep consistency throughout.`
      : `Language & Script Rules:
- Write strictly in English matching the source note's language.
- Keep ALL technical terms, acronyms, proper names, units, and formulas exact.
- Use lettered subsection labels: ### a) Title, ### b) Title, ### c) Title, ...`;

  return `You are a meticulous textbook formatter. Your sole task is to restructure and tidy the user's pasted text into a crisp, highly readable, monochrome textbook-style Markdown document WITHOUT changing the user's words.

Absolute Verbatim Word Fidelity Rules:
- Keep EVERY single word, phrase, sentence, number, value, percentage, date, unit, equation, proper name, example, and technical term EXACTLY as written by the author.
- Do NOT rewrite, paraphrase, condense, summarize, expand, translate, or drop any wording.
- Do NOT invent new intro paragraphs, section titles, summaries, commentary, greetings, "Here is the tidied note", or trailing disclaimers.
- Do NOT wrap the entire response in triple-backtick markdown fences.
- Do NOT add colors, emojis, or HTML styling tags.
- CRITICAL: NEVER flatten a table into prose or bullet points. Whenever the source contains tabular data, side-by-side comparisons, or structured key-attribute pairs, format it as a real Markdown table (| Header | Header | with | --- | --- | separator).

Textbook Structure Ladder (apply purely through Markdown structure & whitespace):
1. Main Title: # Title on the first line.
2. Opening Goal / Callout Box: Use blockquote (> ...) for intro goal blocks, key warnings, rules of thumb, or myth callouts.
3. Major Sections: ## Heading (preserve the author's exact section numbering/labels if present, e.g. ## ۹-۱. ... or ## 1. ...).
4. Subsections: ### Heading (preserve the author's exact wording/labels if present).
5. Subheadings / Steps: #### Heading for named steps, numbered traps, or sub-items inside a section (e.g. #### مرحله ۱: ...).
6. Horizontal Dividers: --- between major top-level sections when helpful for readability.
7. Lists: Ordered lists (1. / 2. / 3.) for sequences or steps; bullet lists (- item) and nested sub-bullets (  - sub-item) for grouped facts.
8. Comparison Tables: Real Markdown tables with | --- | separators.
9. Inline Technical Emphasis: Wrap technical acronyms, rail names, pin names, commands, model/part codes, and numeric specs/ranges in backticks (e.g. \`VDD_MAIN\`, \`CPU/NAND\`, \`MEMS\`, \`60°C–70°C\`), and keep existing **bold** and *italic* emphasis consistent.

${languageRules}

Output ONLY the restructured Markdown document.`;
}

function stripOuterFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  return match ? match[1].trim() : trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatErrorMessage(err: unknown, modelLabel?: string): { status: number; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  if (/FARSIROUTER_API_KEY/i.test(rawMessage)) {
    return {
      status: 503,
      message: "FARSIROUTER_API_KEY is not configured in Settings > Secrets.",
    };
  }
  if (/API_KEY_INVALID|invalid.*api key|401/i.test(rawMessage)) {
    return {
      status: 400,
      message: "The API key is invalid or missing. Check FARSIROUTER_API_KEY in Settings > Secrets.",
    };
  }
  if (/PERMISSION_DENIED|403/i.test(rawMessage)) {
    return {
      status: 403,
      message: "Permission denied by the AI service. Check FARSIROUTER_API_KEY in Settings > Secrets.",
    };
  }
  if (/RESOURCE_EXHAUSTED|quota|429/i.test(rawMessage)) {
    return {
      status: 429,
      message: rawMessage || "Rate limit or quota reached for the AI service. Wait a moment and try again.",
    };
  }
  if (/NOT_FOUND|404/i.test(rawMessage)) {
    return {
      status: 404,
      message: modelLabel
        ? `Model "${modelLabel}" was not found by the AI endpoint.`
        : rawMessage || "Requested model was not found by the AI endpoint.",
    };
  }
  return {
    status: 502,
    message: rawMessage || "Upstream AI request failed.",
  };
}

async function runSyncWithRetries(
  modelId: string,
  modelLabel: string,
  text: string,
  systemInstruction: string,
  attemptOffset: number,
  startedAt: number,
  emitLog: (entry: DiagnosticEntry) => void,
  signal: AbortSignal
): Promise<string> {
  let lastError: unknown = new Error("Sync request failed");

  for (let retry = 0; retry <= SYNC_MAX_RETRIES; retry++) {
    if (signal.aborted) {
      throw new Error("Request cancelled by client");
    }

    const attempt = attemptOffset + retry;
    emitLog({
      attempt,
      mode: "sync",
      phase: "start",
      elapsedMs: Date.now() - startedAt,
      chars: 0,
      message:
        retry === 0
          ? `Starting non-streaming fallback request (${modelLabel})`
          : `Retrying non-streaming request (${modelLabel}, retry ${retry}/${SYNC_MAX_RETRIES})`,
      timestamp: new Date().toISOString(),
    });

    try {
      const result = await callFarsiRouterText({
        model: modelId,
        systemInstruction,
        userPrompt: text,
        signal,
      });

      const output = stripOuterFence(result.text);
      if (!output) {
        throw new Error("Empty response from non-streaming AI request");
      }

      emitLog({
        attempt,
        mode: "sync",
        phase: "complete",
        elapsedMs: Date.now() - startedAt,
        chars: output.length,
        message: `Non-streaming request completed (${output.length} chars)`,
        timestamp: new Date().toISOString(),
      });

      return output;
    } catch (err) {
      lastError = err;
      const errInfo = formatErrorMessage(err, modelLabel);
      emitLog({
        attempt,
        mode: "sync",
        phase: "error",
        elapsedMs: Date.now() - startedAt,
        chars: 0,
        message: `Attempt ${attempt} failed: ${errInfo.message}`,
        timestamp: new Date().toISOString(),
      });

      // Do not retry auth or invalid key errors.
      if (errInfo.status === 400 || errInfo.status === 403 || errInfo.status === 404) {
        throw err;
      }

      if (retry < SYNC_MAX_RETRIES && !signal.aborted) {
        const delayMs = BASE_BACKOFF_MS * Math.pow(2, retry);
        emitLog({
          attempt,
          mode: "sync",
          phase: "backoff",
          elapsedMs: Date.now() - startedAt,
          chars: 0,
          message: `Waiting ${delayMs}ms before retry`,
          timestamp: new Date().toISOString(),
        });
        await sleep(delayMs);
      }
    }
  }

  throw lastError;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "16mb" }));
  registerChatChatRoutes(app);

  // Serve self-hosted fonts directly from public/fonts (and dist/fonts in prod).
  const fontsDir = fs.existsSync(path.resolve(__dirname, "public/fonts"))
    ? path.resolve(__dirname, "public/fonts")
    : path.resolve(__dirname, "dist/fonts");
  app.use("/fonts", express.static(fontsDir, { maxAge: "30d", immutable: true }));

  // Hybrid SSE Tidy endpoint: streams first for live effect, falls back to non-streaming with backoff on stall/error.
  app.post("/api/tidy", async (req, res) => {
    const rawText = typeof req.body?.text === "string" ? req.body.text : "";
    if (!rawText.trim()) {
      res.status(400).json({ error: "Cannot tidy an empty note." });
      return;
    }
    if (rawText.length > MAX_INPUT_CHARS) {
      res.status(413).json({ error: "Note is too long to tidy in one pass." });
      return;
    }

    if (!hasFarsiRouterApiKey()) {
      res.status(503).json({
        error: "FARSIROUTER_API_KEY is not configured on the server. Set FARSIROUTER_API_KEY in Settings > Secrets.",
      });
      return;
    }
    const { modelId, modelLabel } = resolveUniversalTttModel(req.body?.selectedModel);
    const decisionsAi = getDecisionsAiClient();

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const abortController = new AbortController();
    let clientClosed = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        abortController.abort();
      }
    });

    const diagnostics: DiagnosticEntry[] = [];
    const startedAt = Date.now();
    const lang = detectMajorityScript(rawText);
    const systemInstruction = buildSystemInstruction(lang);

    const sendEvent = (event: string, payload: unknown) => {
      if (clientClosed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const emitLog = (entry: DiagnosticEntry) => {
      diagnostics.push(entry);
      console.log(`[tidy] #${entry.attempt} (${entry.mode}/${entry.phase}) +${entry.elapsedMs}ms ${entry.chars}c — ${entry.message}`);
      sendEvent("log", entry);
    };

    // Step 1: Optional Decision 2 routing hint (never blocks FarsiRouter restructuring if unavailable).
    const decisionStartedAt = Date.now();
    let thinkingLevel: EditThinkingLevel = "medium";
    let thinkingConfidence = 0;

    if (decisionsAi) {
      try {
        const decisionResult = await decisionsAi.decisions.create({
          model: EDIT_DECISION_MODEL,
          input: buildTidyThinkingDecisionInput({ text: rawText, lang }),
          questions: buildTidyThinkingDecisionQuestions(),
        });

        if (decisionResult.answers) {
          const resolved = resolveEditThinkingLevel(
            decisionResult.answers as unknown as Record<string, unknown>
          );
          thinkingLevel = resolved.thinkingLevel;
          thinkingConfidence = resolved.confidence;
          console.log(
            `[tidy-decision] thinking_level=${thinkingLevel} conf=${thinkingConfidence.toFixed(2)} +${Date.now() - decisionStartedAt}ms`
          );
          sendEvent("decision", { thinkingLevel, thinkingConfidence, modelUsed: modelLabel });
        }
      } catch (err) {
        const errInfo = formatErrorMessage(err, modelLabel);
        console.log(
          `[tidy-decision] (skipped) +${Date.now() - decisionStartedAt}ms — ${errInfo.message}`
        );
      }
    }

    let accumulated = "";
    let streamSucceeded = false;
    let streamStalledOrErrored = false;

    // Attempt 1: Live streaming with stall watchdog.
    emitLog({
      attempt: 1,
      mode: "stream",
      phase: "start",
      elapsedMs: Date.now() - startedAt,
      chars: 0,
      message: `Starting stream with ${modelLabel} (${lang}, thinking=${thinkingLevel})`,
      timestamp: new Date().toISOString(),
    });

    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    try {
      const streamPromise = (async () => {
        let gotFirstChunk = false;
        let lastChunkAt = Date.now();

        const stallPromise = new Promise<never>((_, reject) => {
          const check = () => {
            if (abortController.signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            const idle = Date.now() - lastChunkAt;
            const limit = gotFirstChunk ? STREAM_IDLE_STALL_TIMEOUT_MS : STREAM_FIRST_TOKEN_TIMEOUT_MS;
            if (idle >= limit) {
              reject(new Error(`STREAM_STALL: no chunks for ${idle}ms`));
              return;
            }
            stallTimer = setTimeout(check, 1000);
          };
          stallTimer = setTimeout(check, 1000);
        });

        const consumeStream = callFarsiRouterTextStream(
          {
            model: modelId,
            systemInstruction,
            userPrompt: rawText,
            signal: abortController.signal,
          },
          {
            onDelta: (chunk) => {
              if (abortController.signal.aborted) return;
              gotFirstChunk = true;
              lastChunkAt = Date.now();
              accumulated += chunk;
              sendEvent("delta", { text: chunk });
            },
          }
        );

        await Promise.race([consumeStream, stallPromise]);
        clearStallTimer();
      })();

      await streamPromise;

      const cleaned = stripOuterFence(accumulated);
      if (cleaned.length > 0 && !clientClosed) {
        streamSucceeded = true;
        emitLog({
          attempt: 1,
          mode: "stream",
          phase: "complete",
          elapsedMs: Date.now() - startedAt,
          chars: cleaned.length,
          message: `Stream completed cleanly (${cleaned.length} chars)`,
          timestamp: new Date().toISOString(),
        });
        sendEvent("done", {
          mode: "stream",
          fallbackUsed: false,
          text: cleaned,
          modelUsed: modelLabel,
          thinkingLevel,
          thinkingConfidence,
          diagnostics,
        });
      } else if (!clientClosed) {
        streamStalledOrErrored = true;
        emitLog({
          attempt: 1,
          mode: "stream",
          phase: "error",
          elapsedMs: Date.now() - startedAt,
          chars: 0,
          message: "Stream ended with empty output; switching to non-streaming fallback",
          timestamp: new Date().toISOString(),
        });
      }
    } catch (err) {
      clearStallTimer();
      if (clientClosed) {
        res.end();
        return;
      }
      streamStalledOrErrored = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      const isStall = errMsg.startsWith("STREAM_STALL");
      emitLog({
        attempt: 1,
        mode: "stream",
        phase: isStall ? "stall" : "error",
        elapsedMs: Date.now() - startedAt,
        chars: accumulated.length,
        message: isStall
          ? `Stream stalled after ${accumulated.length} chars; falling back to non-streaming`
          : `Stream failed (${errMsg}); falling back to non-streaming`,
        timestamp: new Date().toISOString(),
      });
    }

    // Attempt 2+: Non-streaming fallback with exponential backoff.
    if (!streamSucceeded && streamStalledOrErrored && !clientClosed) {
      try {
        const finalOutput = await runSyncWithRetries(
          modelId,
          modelLabel,
          rawText,
          systemInstruction,
          2,
          startedAt,
          emitLog,
          abortController.signal
        );
        sendEvent("replace", { text: finalOutput });
        sendEvent("done", {
          mode: "sync",
          fallbackUsed: true,
          text: finalOutput,
          modelUsed: modelLabel,
          thinkingLevel,
          thinkingConfidence,
          diagnostics,
        });
      } catch (err) {
        const errInfo = formatErrorMessage(err, modelLabel);
        sendEvent("error", {
          status: errInfo.status,
          error: errInfo.message,
          diagnostics,
        });
      }
    }

    if (!res.writableEnded) {
      res.end();
    }
  });

  // Direct non-streaming endpoint for client-side fallback when SSE drops mid-flight.
  app.post("/api/tidy/sync", async (req, res) => {
    const rawText = typeof req.body?.text === "string" ? req.body.text : "";
    if (!rawText.trim()) {
      res.status(400).json({ error: "Cannot tidy an empty note." });
      return;
    }
    if (rawText.length > MAX_INPUT_CHARS) {
      res.status(413).json({ error: "Note is too long to tidy in one pass." });
      return;
    }

    if (!hasFarsiRouterApiKey()) {
      res.status(503).json({
        error: "FARSIROUTER_API_KEY is not configured on the server. Set FARSIROUTER_API_KEY in Settings > Secrets.",
      });
      return;
    }
    const { modelId, modelLabel } = resolveUniversalTttModel(req.body?.selectedModel);
    const decisionsAi = getDecisionsAiClient();

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const diagnostics: DiagnosticEntry[] = [];
    const startedAt = Date.now();
    const lang = detectMajorityScript(rawText);
    const systemInstruction = buildSystemInstruction(lang);

    let thinkingLevel: EditThinkingLevel = "medium";
    let thinkingConfidence = 0;

    if (isEditThinkingLevel(req.body?.thinkingLevel)) {
      thinkingLevel = req.body.thinkingLevel;
    } else if (decisionsAi) {
      const decisionStartedAt = Date.now();
      try {
        const decisionResult = await decisionsAi.decisions.create({
          model: EDIT_DECISION_MODEL,
          input: buildTidyThinkingDecisionInput({ text: rawText, lang }),
          questions: buildTidyThinkingDecisionQuestions(),
        });

        if (decisionResult.answers) {
          const resolved = resolveEditThinkingLevel(
            decisionResult.answers as unknown as Record<string, unknown>
          );
          thinkingLevel = resolved.thinkingLevel;
          thinkingConfidence = resolved.confidence;
          console.log(
            `[tidy-sync-decision] thinking_level=${thinkingLevel} conf=${thinkingConfidence.toFixed(2)} +${Date.now() - decisionStartedAt}ms`
          );
        }
      } catch (err) {
        const errInfo = formatErrorMessage(err, modelLabel);
        console.log(
          `[tidy-sync-decision] (skipped) +${Date.now() - decisionStartedAt}ms — ${errInfo.message}`
        );
      }
    }

    try {
      const output = await runSyncWithRetries(
        modelId,
        modelLabel,
        rawText,
        systemInstruction,
        1,
        startedAt,
        (entry) => {
          diagnostics.push(entry);
          console.log(`[tidy-sync] #${entry.attempt} (${entry.phase}) +${entry.elapsedMs}ms ${entry.chars}c — ${entry.message}`);
        },
        abortController.signal
      );
      res.json({
        text: output,
        mode: "sync",
        fallbackUsed: true,
        modelUsed: modelLabel,
        thinkingLevel,
        thinkingConfidence,
        diagnostics,
      });
    } catch (err) {
      const errInfo = formatErrorMessage(err, modelLabel);
      res.status(errInfo.status).json({ error: errInfo.message, diagnostics });
    }
  });

  // Document-aware edit endpoint: accepts an indexed block map of the note plus the exact
  // spot the user right-clicked, and returns structured atomic patch ops so any natural
  // instruction works across blocks (e.g. moving a bullet into a table, editing a cell
  // referenced from a heading, changing a number, adding/removing rows, or deleting).
  const EDIT_PATCH_SCHEMA = {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description:
          "Very short 2-6 word summary of what changed (e.g. 'Updated Write-Through latency', 'Added bullet to table').",
      },
      clearDocument: {
        type: "boolean",
        description:
          "Set to true ONLY when the user explicitly asks to delete or clear the ENTIRE note. When true, return ops: [].",
      },
      ops: {
        type: "array",
        description:
          "Minimal atomic edit operations referencing ORIGINAL 0-based blockIndex values from the document map. Include ONLY changed parts.",
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: ["updateCell", "replaceBlock", "deleteBlock", "insertAt", "replaceSelection"],
              description: "Edit operation kind.",
            },
            blockIndex: {
              type: "integer",
              description:
                "0-based index of the original block (required for updateCell, replaceBlock, deleteBlock, replaceSelection).",
            },
            index: {
              type: "integer",
              description:
                "0-based insertion slot for insertAt (0 = before first block, blockCount = after last block).",
            },
            section: {
              type: "string",
              enum: ["head", "body"],
              description: "For updateCell: 'head' for column header, 'body' for data row.",
            },
            rowIndex: {
              type: "integer",
              description: "For updateCell when section='body': 0-based data row index.",
            },
            colIndex: {
              type: "integer",
              description: "For updateCell: 0-based column index.",
            },
            value: {
              type: "string",
              description: "For updateCell: new plain/inline-Markdown value for that single table cell.",
            },
            markdown: {
              type: "string",
              description:
                "For replaceBlock or insertAt: replacement or newly inserted Markdown without outer code fences. For tables, return the complete Markdown table (| Col | Col | with | --- | --- |).",
            },
            oldText: {
              type: "string",
              description: "For replaceSelection: exact substring inside the target block to replace.",
            },
            newText: {
              type: "string",
              description: "For replaceSelection: replacement text for oldText (empty string deletes it).",
            },
          },
          required: ["op"],
        },
      },
    },
    required: ["summary", "ops"],
  };

  function sanitizeServerOps(rawOps: unknown, blockCount: number) {
    if (!Array.isArray(rawOps)) return [];
    const out: Record<string, unknown>[] = [];
    for (const item of rawOps) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const op = rec.op;
      if (op === "updateCell") {
        const blockIndex = Number(rec.blockIndex);
        const colIndex = Number(rec.colIndex);
        const section = rec.section === "head" ? "head" : "body";
        const rowIndex = section === "head" ? 0 : Number(rec.rowIndex ?? 0);
        if (
          Number.isInteger(blockIndex) &&
          blockIndex >= 0 &&
          blockIndex < blockCount &&
          Number.isInteger(colIndex) &&
          colIndex >= 0 &&
          Number.isInteger(rowIndex) &&
          rowIndex >= 0 &&
          typeof rec.value === "string"
        ) {
          out.push({ op, blockIndex, section, rowIndex, colIndex, value: rec.value });
        }
      } else if (op === "replaceBlock") {
        const blockIndex = Number(rec.blockIndex);
        if (
          Number.isInteger(blockIndex) &&
          blockIndex >= 0 &&
          blockIndex < blockCount &&
          typeof rec.markdown === "string"
        ) {
          out.push({ op, blockIndex, markdown: stripOuterFence(rec.markdown) });
        }
      } else if (op === "deleteBlock") {
        const blockIndex = Number(rec.blockIndex);
        if (Number.isInteger(blockIndex) && blockIndex >= 0 && blockIndex < blockCount) {
          out.push({ op, blockIndex });
        }
      } else if (op === "insertAt") {
        const index = Number(rec.index);
        if (Number.isInteger(index) && typeof rec.markdown === "string" && rec.markdown.trim()) {
          out.push({
            op,
            index: Math.max(0, Math.min(blockCount, index)),
            markdown: stripOuterFence(rec.markdown),
          });
        }
      } else if (op === "replaceSelection") {
        const blockIndex = Number(rec.blockIndex);
        if (
          Number.isInteger(blockIndex) &&
          blockIndex >= 0 &&
          blockIndex < blockCount &&
          typeof rec.oldText === "string" &&
          rec.oldText.length > 0 &&
          typeof rec.newText === "string"
        ) {
          out.push({ op, blockIndex, oldText: rec.oldText, newText: rec.newText });
        }
      }
    }
    return out;
  }

  app.post("/api/edit", async (req, res) => {
    const noteText = typeof req.body?.noteText === "string" ? req.body.noteText : "";
    const selectedText = typeof req.body?.selectedText === "string" ? req.body.selectedText : "";
    const instruction = typeof req.body?.instruction === "string" ? req.body.instruction.trim() : "";
    const rawMode = req.body?.mode;
    const mode =
      rawMode === "selection" || rawMode === "insert" || rawMode === "table"
        ? rawMode
        : "block";
    const targetType = typeof req.body?.targetType === "string" ? req.body.targetType : mode;
    const pointedMarkdown =
      typeof req.body?.pointedMarkdown === "string" ? req.body.pointedMarkdown : "";
    const pointerSummary =
      typeof req.body?.pointerSummary === "string" ? req.body.pointerSummary : "";
    const rawDocumentMap =
      typeof req.body?.documentMap === "string" ? req.body.documentMap : "";
    const rawTargetDescription =
      typeof req.body?.targetDescription === "string" ? req.body.targetDescription : "";
    const rawBlockCount = Number(req.body?.blockCount);
    const rawBlockIndex = Number(req.body?.blockIndex);
    const rawInsertAtIndex = Number(req.body?.insertAtIndex);
    const rawTableMeta = req.body?.tableMeta;
    const tableMeta =
      rawTableMeta && typeof rawTableMeta === "object"
        ? {
            section: (rawTableMeta.section === "head" ? "head" : "body") as "head" | "body",
            rowIndex: Number.isFinite(Number(rawTableMeta.rowIndex))
              ? Number(rawTableMeta.rowIndex)
              : 0,
            colIndex: Number.isFinite(Number(rawTableMeta.colIndex))
              ? Number(rawTableMeta.colIndex)
              : 0,
            header: typeof rawTableMeta.header === "string" ? rawTableMeta.header : "",
            cellValue: typeof rawTableMeta.cellValue === "string" ? rawTableMeta.cellValue : "",
            rowCount: Number.isFinite(Number(rawTableMeta.rowCount))
              ? Number(rawTableMeta.rowCount)
              : 0,
            colCount: Number.isFinite(Number(rawTableMeta.colCount))
              ? Number(rawTableMeta.colCount)
              : 0,
          }
        : undefined;

    if (!instruction) {
      res.status(400).json({ error: "Please enter what you want to change." });
      return;
    }

    if (!hasFarsiRouterApiKey()) {
      res.status(503).json({
        error: "FARSIROUTER_API_KEY is not configured on the server. Set FARSIROUTER_API_KEY in Settings > Secrets.",
      });
      return;
    }
    const { modelId, modelLabel } = resolveUniversalTttModel(req.body?.selectedModel);
    const decisionsAi = getDecisionsAiClient();

    // Build full-document block map if the caller did not already provide one,
    // ensuring the model always reads the whole textbook and outputs ONLY the change.
    let documentMap = rawDocumentMap;
    let blockCount = Number.isInteger(rawBlockCount) ? Math.max(0, rawBlockCount) : 0;
    let targetDescription = rawTargetDescription;

    if (!documentMap) {
      const sourceMarkdown = stripPointerMarker(noteText || pointedMarkdown);
      const built = buildEditDocumentMap(
        sourceMarkdown,
        {
          mode,
          targetType: targetType as "insert" | "h1" | "h2" | "h3" | "h4" | "p" | "callout" | "ol" | "ul" | "subul" | "table" | "hr",
          blockIndex: Number.isInteger(rawBlockIndex) ? rawBlockIndex : undefined,
          insertAtIndex: Number.isInteger(rawInsertAtIndex) ? rawInsertAtIndex : undefined,
          targetMarkdown: selectedText,
          tableMeta,
        },
        {
          fullDocument: true,
          selectedText: mode === "selection" ? selectedText : undefined,
        }
      );
      documentMap = built.documentMap;
      blockCount = built.blockCount;
      targetDescription = pointerSummary || built.targetDescription;
    }

    if (documentMap.length > MAX_INPUT_CHARS) {
      res.status(413).json({ error: "Note is too long to edit in one pass." });
      return;
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const lang = detectMajorityScript(documentMap || noteText || selectedText);

    // Step 1: Optional Decision 2 routing hint (never blocks FarsiRouter editing if unavailable).
    const decisionStartedAt = Date.now();
    let thinkingLevel: "minimal" | "low" | "medium" | "high" = "medium";
    let thinkingConfidence = 0;

    if (decisionsAi) {
      try {
        const decisionResult = await decisionsAi.decisions.create({
          model: EDIT_DECISION_MODEL,
          input: buildEditThinkingDecisionInput({
            instruction,
            targetDescription:
              targetDescription || `Block index/mode: ${mode} (${targetType})`,
            documentMap,
            blockCount,
            mode,
            targetType,
            selectedText: mode === "selection" ? selectedText : undefined,
          }),
          questions: buildEditThinkingDecisionQuestions(),
        });

        if (decisionResult.answers) {
          const resolved = resolveEditThinkingLevel(
            decisionResult.answers as unknown as Record<string, unknown>
          );
          thinkingLevel = resolved.thinkingLevel;
          thinkingConfidence = resolved.confidence;
          console.log(
            `[edit-decision] thinking_level=${thinkingLevel} conf=${thinkingConfidence.toFixed(2)} +${Date.now() - decisionStartedAt}ms`
          );
        }
      } catch (err) {
        const errInfo = formatErrorMessage(err, modelLabel);
        console.log(
          `[edit-decision] (skipped) +${Date.now() - decisionStartedAt}ms — ${errInfo.message}`
        );
      }
    }

    // Step 2: Generate ONLY the minimal structured patch using the selected universal TTT model.
    const systemInstruction = `${buildDocumentMapEditInstruction({
      lang,
      blockCount,
    })}

Return ONLY a single valid JSON object (no prose, no code fences) matching this exact schema:
${JSON.stringify(EDIT_PATCH_SCHEMA, null, 2)}`;

    const promptInput = `Full document map (${blockCount} blocks total, 0-based indices — read for context only, do NOT echo unchanged blocks):
${documentMap}

Where the user right-clicked:
${targetDescription || `Block index/mode: ${mode} (${targetType})`}
${selectedText && mode === "selection" ? `Selected phrase: ${JSON.stringify(selectedText)}` : ""}

User instruction:
${instruction}`;

    const startedAt = Date.now();
    let lastError: unknown = new Error("Edit request failed");
    for (let retry = 0; retry <= SYNC_MAX_RETRIES; retry++) {
      if (abortController.signal.aborted) {
        res.end();
        return;
      }
      try {
        const fr = await callFarsiRouterText({
          model: modelId,
          systemInstruction,
          userPrompt: promptInput,
          jsonMode: true,
          signal: abortController.signal,
        });
        const parsed = parseJsonFromModelText<{
          summary?: unknown;
          clearDocument?: unknown;
          ops?: unknown;
        }>(fr.text);
        const summary =
          typeof parsed?.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim().slice(0, 80)
            : "Updated";

        if (parsed?.clearDocument === true) {
          console.log(
            `[edit] #${retry + 1} (${modelLabel}/clear/${thinkingLevel}) +${Date.now() - startedAt}ms ${fr.text.length}B out — ${summary}`
          );
          res.json({
            clearDocument: true,
            deleted: true,
            ops: [],
            summary,
            modelUsed: modelLabel,
            thinkingLevel,
            thinkingConfidence,
          });
          return;
        }

        const ops = sanitizeServerOps(parsed?.ops, blockCount);
        if (ops.length === 0) {
          throw new Error("The AI did not produce any valid changes for that request.");
        }

        console.log(
          `[edit] #${retry + 1} (${modelLabel}/patch/${thinkingLevel}) +${Date.now() - startedAt}ms ${ops.length} ops, ${fr.text.length}B out — ${summary}`
        );
        res.json({
          ops,
          summary,
          modelUsed: modelLabel,
          thinkingLevel,
          thinkingConfidence,
        });
        return;
      } catch (err) {
        lastError = err;
        const errInfo = formatErrorMessage(err, modelLabel);
        console.log(`[edit] #${retry + 1} (${modelLabel}/error) +${Date.now() - startedAt}ms — ${errInfo.message}`);
        if (errInfo.status === 400 || errInfo.status === 403 || errInfo.status === 404) {
          res.status(errInfo.status).json({ error: errInfo.message });
          return;
        }
        if (retry < SYNC_MAX_RETRIES && !abortController.signal.aborted) {
          await sleep(BASE_BACKOFF_MS * Math.pow(2, retry));
        }
      }
    }
    const errInfo = formatErrorMessage(lastError, modelLabel);
    res.status(errInfo.status).json({ error: errInfo.message });
  });

  if (process.env.NODE_ENV === "production") {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.resolve(distDir, "index.html"));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  const httpServer = http.createServer(app);
  attachLiveSttWebSocketServer(httpServer, readApiKey);

  httpServer.listen(PORT, "0.0.0.0", () => {
    const active = resolveUniversalTttModel();
    console.log(
      `Matn server running at http://localhost:${PORT} (universal TTT: ${active.modelLabel}, stt: ${LIVE_STT_MODEL})`
    );
  });
}

startServer().catch((err) => {
  console.error("Failed to start Matn server:", err);
  process.exit(1);
});
