import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PERSIAN_SOURCES_THRESHOLD,
  WEB_SEARCH_THRESHOLD,
  buildPreAnswerQuestions,
  buildTriStateSystemInstruction,
  extractInlineSources,
  mergeWebSources,
  resolvePreAnswerDecisionPlan,
  sanitizeSourceUrl,
} from '../shared/learnerLogic.ts';
import {
  buildTavilyQuery,
  containsPersian,
  formatTavilyContext,
  resolveTavilySearchQuery,
} from '../server/tavily.ts';
import type { ChatMessage, Textbook } from '../shared/types.ts';

const sampleTextbook: Textbook = {
  id: 'tb_1',
  title: 'iPhone 18 Pro Max',
  subject_path: 'hardware/iphone-18-pm',
  domain_tags: ['pmic'],
  content: '# Overview\nPower rail notes.',
  archived: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

describe('Decision 2 Tavily web search routing', () => {
  it('includes web_search_needed question in Decision 2 plan questions', () => {
    const questions = buildPreAnswerQuestions(true, 'auto');
    assert.equal(questions.web_search_needed.type, 'noul');
    assert.ok(questions.web_search_needed.instructions.toLowerCase().includes('tavily'));
  });

  it('triggers web search when Decision 2 score meets or exceeds threshold', () => {
    const triggered = resolvePreAnswerDecisionPlan(
      { web_search_needed: { noul: WEB_SEARCH_THRESHOLD } },
      'auto',
      120,
    );
    assert.equal(triggered.web_search_triggered, true);
    assert.equal(triggered.web_search_score, WEB_SEARCH_THRESHOLD);

    const skipped = resolvePreAnswerDecisionPlan(
      { web_search_needed: { noul: WEB_SEARCH_THRESHOLD - 0.1 } },
      'auto',
      120,
    );
    assert.equal(skipped.web_search_triggered, false);
  });

  it('builds compact Tavily query from latest user message', () => {
    const shortChat: ChatMessage[] = [
      { id: '1', role: 'user', text: 'latest price?', timestamp: '2026-01-01T00:00:00.000Z' },
    ];
    assert.equal(buildTavilyQuery(shortChat, sampleTextbook), 'iPhone 18 Pro Max latest price?');

    const longChat: ChatMessage[] = [
      {
        id: '2',
        role: 'user',
        text: 'What is the latest USB PD 3.2 specification voltage range for laptops in 2026?',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    ];
    assert.equal(
      buildTavilyQuery(longChat, sampleTextbook),
      'What is the latest USB PD 3.2 specification voltage range for laptops in 2026?',
    );
  });

  it('formats Tavily results and injects them into system instruction only when present', () => {
    const formatted = formatTavilyContext({
      query: 'test query',
      answer: 'Short summary',
      results: [{ title: 'Spec Page', url: 'https://example.com/spec', content: 'Snippet text' }],
      latencyMs: 250,
    });
    assert.ok(formatted.includes('Query: test query'));
    assert.ok(formatted.includes('Summary: Short summary'));
    assert.ok(formatted.includes('https://example.com/spec'));

    const plan = resolvePreAnswerDecisionPlan({ web_search_needed: { noul: 0.9 } }, 'auto', 50);
    const withWeb = buildTriStateSystemInstruction({
      activeModelLabel: 'GPT-6.2 Sol',
      activeTextbook: sampleTextbook,
      retrievedState: [],
      plan,
      operatingRules: '',
      targetLanguage: 'English',
      webSearchContext: formatted,
    });
    assert.ok(withWeb.includes('LIVE WEB SEARCH RESULTS (TAVILY)'));
    assert.ok(withWeb.includes('https://example.com/spec'));
    assert.ok(withWeb.includes("Thoughts tab"));

    const withoutWeb = buildTriStateSystemInstruction({
      activeModelLabel: 'GPT-6.2 Sol',
      activeTextbook: sampleTextbook,
      retrievedState: [],
      plan,
      operatingRules: '',
      targetLanguage: 'English',
    });
    assert.ok(!withoutWeb.includes('LIVE WEB SEARCH RESULTS (TAVILY)'));
  });

  it('extracts inline markdown citations into structured sources and cleans visible text', () => {
    const sample = [
      'Most-watched right now (JustWatch top 10)',
      '- **Pluribus** — Prime Video (#1)',
      '- **Stranger Things** — Netflix',
      'Source: [JustWatch top 10](https://www.facebook.com/justwatch/posts/1198120735769897)',
      'Critic favorites if you want quality over hype',
      '- **The Bear** (Hulu), **Mo** (Netflix) — [GEEKSPIN](https://geekspin.co/the-best-tv-shows-to-stream-right-now)',
      '- **Alien: Earth** (FX) — [Paste](https://www.pastemagazine.com/tv/best-tv-shows)',
      '- **Carrie** S1 (Prime Video) — [Boston.com]',
      'Check [MDN docs](https://developer.mozilla.org/en-US/) for details.',
      'منبع: [مرجع فارسی](https://example.ir/guide)',
      '```md',
      '[Keep in code](https://example.com/in-code)',
      '```',
      'Inline code `[also keep](https://example.com/inline-code)`.',
    ].join('\n');

    const { cleanText, sources } = extractInlineSources(sample);
    assert.ok(!cleanText.includes('Source:'));
    assert.ok(!cleanText.includes('منبع:'));
    assert.ok(!cleanText.includes('https://www.facebook.com/justwatch/posts/1198120735769897'));
    assert.ok(!cleanText.includes('[GEEKSPIN]'));
    assert.ok(!cleanText.includes('[Paste]'));
    assert.ok(!cleanText.includes('[Boston.com]'));
    assert.ok(cleanText.includes('Check MDN docs for details.'));
    assert.ok(cleanText.includes('[Keep in code](https://example.com/in-code)'));
    assert.ok(cleanText.includes('`[also keep](https://example.com/inline-code)`'));
    assert.equal(sources.length, 5);
    assert.deepEqual(
      sources.map((s) => s.title),
      ['JustWatch top 10', 'GEEKSPIN', 'Paste', 'MDN docs', 'مرجع فارسی'],
    );
  });

  it('merges and deduplicates web sources while rejecting unsafe URLs', () => {
    assert.equal(sanitizeSourceUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeSourceUrl('https://example.com/a'), 'https://example.com/a');

    const merged = mergeWebSources(
      [{ title: 'Example', url: 'https://example.com/a/', snippet: 'From Tavily' }],
      [
        { title: 'Duplicate', url: 'https://example.com/a' },
        { title: 'Bad', url: 'javascript:void(0)' },
        { title: 'Second', url: 'https://example.org/b' },
      ],
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].snippet, 'From Tavily');
    assert.equal(merged[1].url, 'https://example.org/b');
  });

  it('defaults web search to English unless Decision 2 flags Persian/Iranian sources', async () => {
    const questions = buildPreAnswerQuestions(false, 'auto');
    assert.equal(questions.persian_web_sources_needed.type, 'noul');

    const globalPlan = resolvePreAnswerDecisionPlan(
      {
        web_search_needed: { noul: 0.9 },
        persian_web_sources_needed: { noul: PERSIAN_SOURCES_THRESHOLD - 0.1 },
      },
      'auto',
      80,
    );
    assert.equal(globalPlan.web_search_language, 'en');

    const localPlan = resolvePreAnswerDecisionPlan(
      {
        web_search_needed: { noul: 0.9 },
        persian_web_sources_needed: { noul: PERSIAN_SOURCES_THRESHOLD },
      },
      'auto',
      80,
    );
    assert.equal(localPlan.web_search_language, 'fa');

    const persianGlobalChat: ChatMessage[] = [
      {
        id: 'p1',
        role: 'user',
        text: 'آخرین اخبار تکنولوژی امروز چیه؟',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    ];
    assert.equal(containsPersian(persianGlobalChat[0].text), true);

    const translated = await resolveTavilySearchQuery({
      activeChat: persianGlobalChat,
      activeTextbook: null,
      preferredLanguage: 'en',
      translateToEnglish: async () => 'latest technology news today',
    });
    assert.equal(translated.language, 'en');
    assert.equal(translated.translatedFromPersian, true);
    assert.equal(translated.query, 'latest technology news today');

    const preserved = await resolveTavilySearchQuery({
      activeChat: [
        {
          id: 'p2',
          role: 'user',
          text: 'سایت‌های خبری فارسی چیا هستن؟',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      ],
      activeTextbook: null,
      preferredLanguage: 'fa',
      translateToEnglish: async () => {
        throw new Error('Should not translate when Persian sources are required');
      },
    });
    assert.equal(preserved.language, 'fa');
    assert.equal(preserved.translatedFromPersian, false);
    assert.equal(preserved.query, 'سایت‌های خبری فارسی چیا هستن؟');

    const fallback = await resolveTavilySearchQuery({
      activeChat: persianGlobalChat,
      activeTextbook: null,
      preferredLanguage: 'en',
      translateToEnglish: async () => null,
    });
    assert.equal(fallback.language, 'fa');
    assert.equal(fallback.translatedFromPersian, false);
    assert.equal(fallback.query, persianGlobalChat[0].text);

    const persianReplyPrompt = buildTriStateSystemInstruction({
      activeModelLabel: 'GPT-6.2 Sol',
      activeTextbook: null,
      retrievedState: [],
      plan: globalPlan,
      operatingRules: '',
      targetLanguage: 'Persian',
      webSearchContext: 'Query: latest technology news today',
    });
    assert.ok(persianReplyPrompt.includes('even if the sources are in English, still reply in Persian'));
  });
});


