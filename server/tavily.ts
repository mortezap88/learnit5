import type { ChatMessage, Textbook } from '../shared/types.ts';

const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_TIMEOUT_MS = 10_000;
const MAX_QUERY_CHARS = 380;

export interface TavilySearchSource {
  title: string;
  url: string;
  content: string;
  score?: number;
}

export interface TavilySearchResult {
  query: string;
  answer?: string;
  results: TavilySearchSource[];
  latencyMs: number;
}

export type TavilyOutcome =
  | { ok: true; data: TavilySearchResult }
  | { ok: false; reason: string };

const PERSIAN_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

/** Returns true when a query contains Persian/Arabic script characters. */
export function containsPersian(text: string): boolean {
  return PERSIAN_SCRIPT_RE.test(text);
}

/**
 * Builds a clean, compact Tavily search query from the latest user message
 * (with optional textbook title context if the message is very short or deictic).
 */
export function buildTavilyQuery(
  activeChat: ChatMessage[],
  activeTextbook: Textbook | null,
): string {
  const latestUser = [...activeChat].reverse().find((m) => m.role === 'user');
  const raw = (latestUser?.text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';

  const tbTitle = activeTextbook?.title?.trim() ?? '';
  const needsContext = raw.split(' ').length <= 4 && tbTitle.length > 0;
  const combined = needsContext ? `${tbTitle} ${raw}` : raw;
  return combined.length > MAX_QUERY_CHARS ? combined.slice(0, MAX_QUERY_CHARS).trim() : combined;
}

/**
 * Resolves the final Tavily search query, translating Persian questions into concise
 * English search queries by default unless Decision 2 marked the turn as needing
 * Persian/Iranian sources.
 */
export async function resolveTavilySearchQuery(params: {
  activeChat: ChatMessage[];
  activeTextbook: Textbook | null;
  preferredLanguage?: 'en' | 'fa';
  translateToEnglish?: (rawQuery: string) => Promise<string | null>;
}): Promise<{ query: string; language: 'en' | 'fa'; translatedFromPersian: boolean }> {
  const raw = buildTavilyQuery(params.activeChat, params.activeTextbook);
  if (!raw) {
    return { query: '', language: params.preferredLanguage ?? 'en', translatedFromPersian: false };
  }

  const targetLang = params.preferredLanguage ?? 'en';
  if (targetLang === 'en' && containsPersian(raw) && params.translateToEnglish) {
    try {
      const translated = (await params.translateToEnglish(raw))?.replace(/\s+/g, ' ').trim() ?? '';
      if (translated && !containsPersian(translated)) {
        return {
          query: translated.length > MAX_QUERY_CHARS ? translated.slice(0, MAX_QUERY_CHARS).trim() : translated,
          language: 'en',
          translatedFromPersian: true,
        };
      }
    } catch {
      // Soft fallback to the original query so web search never breaks.
    }
  }

  return {
    query: raw,
    language: containsPersian(raw) ? 'fa' : 'en',
    translatedFromPersian: false,
  };
}

/**
 * Formats Tavily results as compact grounded context for the chat system instruction.
 */
export function formatTavilyContext(result: TavilySearchResult | null): string {
  if (!result) return '';
  const lines: string[] = [`Query: ${result.query}`];
  if (result.answer?.trim()) {
    lines.push(`Summary: ${result.answer.trim().slice(0, 800)}`);
  }
  result.results.slice(0, 5).forEach((item, idx) => {
    const title = item.title?.trim() || item.url;
    const snippet = item.content?.replace(/\s+/g, ' ').trim().slice(0, 550);
    lines.push(`[${idx + 1}] ${title} — ${item.url}${snippet ? `\n    ${snippet}` : ''}`);
  });
  return lines.join('\n');
}

/**
 * Runs a server-side web search via Tavily. Fails softly if TAVILY_API_KEY is unset
 * or if the request times out/errors so chat never breaks.
 */
export async function searchTavily(query: string): Promise<TavilyOutcome> {
  const apiKey = process.env.TAVILY_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_TAVILY_API_KEY') {
    return { ok: false, reason: 'TAVILY_API_KEY not configured' };
  }

  const trimmed = query.trim().slice(0, MAX_QUERY_CHARS);
  if (!trimmed) {
    return { ok: false, reason: 'Empty search query' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TAVILY_TIMEOUT_MS);
  const start = Date.now();

  try {
    const response = await fetch(TAVILY_SEARCH_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        query: trimmed,
        search_depth: 'basic',
        max_results: 5,
        include_answer: true,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      return {
        ok: false,
        reason: `Tavily HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 120)}` : ''}`,
      };
    }

    const payload = (await response.json()) as {
      answer?: unknown;
      results?: Array<{
        title?: unknown;
        url?: unknown;
        content?: unknown;
        score?: unknown;
      }>;
    };

    const results: TavilySearchSource[] = Array.isArray(payload.results)
      ? payload.results
          .filter(
            (r): r is { title?: unknown; url: string; content?: unknown; score?: unknown } =>
              Boolean(r && typeof r.url === 'string' && r.url.trim()),
          )
          .slice(0, 5)
          .map((r) => ({
            title: typeof r.title === 'string' ? r.title : r.url,
            url: r.url,
            content: typeof r.content === 'string' ? r.content : '',
            ...(typeof r.score === 'number' ? { score: r.score } : {}),
          }))
      : [];

    return {
      ok: true,
      data: {
        query: trimmed,
        ...(typeof payload.answer === 'string' && payload.answer.trim()
          ? { answer: payload.answer.trim() }
          : {}),
        results,
        latencyMs: Date.now() - start,
      },
    };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'Tavily search timed out'
          : err.message
        : 'Tavily request failed';
    return { ok: false, reason: msg };
  } finally {
    clearTimeout(timer);
  }
}
