import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { StrategyParams } from '../src/strategy/params.js';
import type { AnalystLevels } from '../src/strategy/zoneReversal.js';

vi.mock('../src/config.js', () => ({
  config: {
    huggingface: {
      token: 'hf_test_token_value',
      baseUrl: 'https://router.huggingface.co/v1',
      model: 'Qwen/Qwen3-14B:fastest',
      timeoutMs: 5_000,
      maxTokens: 200,
    },
    llm: {
      decisionIntervalMinutes: 5,
      minHoldMinutes: 15,
      targetNetPnlPct: 8,
      newsLookbackDays: 30,
      newsItemsPerSymbol: 8,
      tradesDir: 'trades',
      universeDir: 'universe',
      kiteInstrumentsPath: 'data/kite-instruments.json',
      kiteIndexUnderlyingsPath: 'data/kite-index-underlyings.json',
    },
    session: {
      quoteLogPath: 'logs/session-quotes.jsonl',
    },
  },
}));

const createMany = vi.fn().mockResolvedValue({ count: 1 });
const findFirst = vi.fn().mockResolvedValue(null);
const findMany = vi.fn().mockResolvedValue([]);

vi.mock('../src/database.js', () => ({
  database: {
    llmTradeDecision: {
      createMany,
      findFirst,
      findMany,
    },
  },
}));

const { HuggingFaceClient } = await import('../src/llm/huggingfaceClient.js');
const {
  allowedActionsForLatest,
  clampDecisionsToAllowed,
  clampWatchlistToTop,
  decisionBatchSchema,
  intersectWatchlistWithCatalog,
  universeSuggestionSchema,
} = await import('../src/llm/schemas.js');
const { persistDecisions, LLM_EXECUTION_BLOCKED_REASON, pricesForDecision } =
  await import('../src/llm/decisionStore.js');
const { filterSnapshotsToSymbols, lastPricesFromSnapshots } =
  await import('../src/llm/quoteLogReader.js');
const { compactNewsForPrompt, buildUniverseMessages, buildDecisionMessages } =
  await import('../src/llm/prompts.js');
const { parseRssItems } = await import('../src/news/NewsService.js');
const { blackScholesPrice } = await import('../src/options/greeksIv.js');
const { fiveMinuteBars, ist, turningDay, uptrendFuturesBars } = await import('./marketFixtures.js');
const { DEFAULT_STRATEGY } = await import('../src/strategy/params.js');
const { formatSignedInr } = await import('../src/strategy/rationale.js');
const { findKiteInstrument } = await import('../src/instruments/kiteInstruments.js');
const { LiveMarketFeed } = await import('../src/services/LiveMarketFeed.js');

describe('parseRssItems', () => {
  it('reads Google-style RSS items', () => {
    const xml = `
      <rss><channel>
        <item><title>Reliance earnings</title><link>https://example.com/1</link><pubDate>Fri, 21 Aug 2026 10:00:00 GMT</pubDate></item>
        <item><title></title><link>https://example.com/2</link></item>
      </channel></rss>
    `;
    expect(parseRssItems(xml, 'RELIANCE', 'google-news-rss', 8)).toEqual([
      {
        symbol: 'RELIANCE',
        title: 'Reliance earnings',
        link: 'https://example.com/1',
        publishedAt: 'Fri, 21 Aug 2026 10:00:00 GMT',
        source: 'google-news-rss',
      },
    ]);
  });
});

describe('HuggingFaceClient.connect', () => {
  it('fails fast when the models endpoint is unauthorized', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => 'invalid token',
    });
    const client = new HuggingFaceClient({ token: 'hf_test_token_value', fetchImpl });
    await expect(client.connect()).rejects.toThrow(/boot check failed \(401/);
    expect(client.isConnected()).toBe(false);
  });

  it('marks the client connected after a successful models list', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ data: [] }),
    });
    const client = new HuggingFaceClient({ token: 'hf_test_token_value', fetchImpl });
    await client.connect();
    expect(client.isConnected()).toBe(true);
  });

  it('caps chat max_tokens to the per-call budget', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"watchlist":[]}' } }] }),
    });
    const client = new HuggingFaceClient({
      token: 'hf_test_token_value',
      fetchImpl,
      maxTokens: 1200,
    });
    await client.connect();
    await client.completeJson([{ role: 'user', content: '{"n":[]}' }], { maxTokens: 400 });
    const chatCall = fetchImpl.mock.calls.find((call) =>
      String(call[0]).includes('/chat/completions'),
    );
    expect(JSON.parse(String(chatCall?.[1]?.body)).max_tokens).toBe(400);
  });
});

describe('compact universe prompts', () => {
  it('keeps material NSE filing text, drops PDF links, and prefers results over noise', () => {
    const news = [
      {
        symbol: 'RELIANCE',
        items: [
          {
            symbol: 'RELIANCE',
            title:
              'Financial Results — Audited standalone and consolidated results for the quarter and year ended 31 Mar 2026 with dividend recommendation',
            link: 'https://nsearchives.nseindia.com/corporate/very-long-attachment-name.pdf',
            publishedAt: '21-Aug-2026 18:30:00',
            source: 'nse-corporate-announcements',
          },
          {
            symbol: 'RELIANCE',
            title: 'Updates',
            link: 'https://example.com/noise',
            publishedAt: '20-Aug-2026',
            source: 'google-news-rss',
          },
          {
            symbol: 'RELIANCE',
            title: 'Newspaper clipping',
            link: 'https://example.com/3',
            publishedAt: '19-Aug-2026',
            source: 'nse-corporate-announcements',
          },
        ],
      },
    ];
    const compact = compactNewsForPrompt(news);
    expect(compact[0]?.k).toBe('RESULT');
    expect(compact[0]?.t).toContain('Audited standalone');
    expect(compact[0]?.t.length).toBeGreaterThan(80);
    expect(JSON.stringify(compact)).not.toContain('nsearchives');
    expect(compact.some((row) => row.t === 'Newspaper clipping')).toBe(false);

    const messages = buildUniverseMessages('2026-08-22T09:00:00+05:30', [
      {
        symbol: 'RELIANCE',
        score: 20,
        pass: true,
        failReasons: [],
        momRiskAdj: 1.2,
        features: {
          sma20: 1400,
          sma50: 1350,
          atrPct: 1.2,
          rsNifty20: 3.1,
          volVs20: 1.4,
          distFrom20HighPct: -1.2,
          ret20Pct: 5,
          eventScore: 10,
          score: 20,
        },
        filings: compact.map((row) => ({ k: row.k, d: row.d, t: row.t, src: row.src })),
      },
    ]);
    expect(messages[1]?.content.length).toBeLessThan(12_000);
    expect(messages[0]?.content).toContain('at most 1');
    expect(messages[0]?.content).toContain('Zero includes is valid');
    expect(messages[1]?.content).toContain('"maxInclude":1');
    expect(messages[1]?.content).not.toContain('outputSchema');
    expect(messages[1]?.content).not.toContain('kiteTradingsymbols');
  });
});

describe('LLM schemas', () => {
  it('maps ENTER_LONG, WAIT, and SELL onto buy/skip/exit and drops leaked tickers', () => {
    const suggestion = universeSuggestionSchema.parse({
      watchlist: [
        { symbol: 'reliance', include: true, rationale: 'earnings follow through' },
        { symbol: 'FAKENS', include: true, rationale: 'hallucinated' },
      ],
    });
    const filtered = intersectWatchlistWithCatalog(suggestion, new Set(['RELIANCE', 'NIFTYBEES']));
    expect(filtered.watchlist.map((item) => item.symbol)).toEqual(['RELIANCE']);
    expect(filtered.exclude.some((item) => item.symbol === 'FAKENS')).toBe(true);

    const batch = decisionBatchSchema.parse({
      decisions: [
        { symbol: 'NIFTYBEES', action: 'ENTER_LONG', rationale: 'breakout' },
        { symbol: 'RELIANCE', action: 'wait', rationale: 'no setup' },
      ],
    });
    expect(batch.decisions[0]?.action).toBe('BUY');
    expect(batch.decisions[1]?.action).toBe('SKIP');
  });

  it('clamps more than one include and allows an empty pick', () => {
    const clamped = clampWatchlistToTop(
      universeSuggestionSchema.parse({
        watchlist: [
          { symbol: 'RELIANCE', include: true, rationale: 'one' },
          { symbol: 'TCS', include: true, rationale: 'two' },
          { symbol: 'INFY', include: true, rationale: 'three' },
        ],
      }),
    );
    expect(clamped.watchlist.map((item) => item.symbol)).toEqual(['RELIANCE']);
    expect(clamped.exclude.some((item) => item.symbol === 'TCS')).toBe(true);
    expect(clamped.exclude.some((item) => item.symbol === 'INFY')).toBe(true);

    const empty = clampWatchlistToTop(
      universeSuggestionSchema.parse({
        watchlist: [{ symbol: 'RELIANCE', include: false, rationale: 'no setup' }],
      }),
    );
    expect(empty.watchlist).toEqual([]);
  });

  it('maps allowed next actions from the latest stored decision', () => {
    expect(allowedActionsForLatest(null)).toEqual(['BUY', 'SKIP']);
    expect(allowedActionsForLatest('EXIT')).toEqual(['BUY', 'SKIP']);
    expect(allowedActionsForLatest('SKIP')).toEqual(['BUY', 'SKIP']);
    expect(allowedActionsForLatest('BUY')).toEqual(['HOLD', 'EXIT']);
    expect(allowedActionsForLatest('HOLD')).toEqual(['HOLD', 'EXIT']);
    expect(
      decisionBatchSchema.parse({
        decisions: [{ symbol: 'RELIANCE', action: 'SKIP', rationale: 'no setup this interval' }],
      }).decisions[0]?.action,
    ).toBe('SKIP');
  });

  it('drops decisions whose action is not allowed for the symbol', () => {
    const parsed = decisionBatchSchema.parse({
      decisions: [
        { symbol: 'RELIANCE', action: 'BUY', rationale: 'illegal after buy' },
        { symbol: 'TCS', action: 'SELL', rationale: 'exit hold' },
      ],
    });
    const { batch, dropped } = clampDecisionsToAllowed(
      parsed,
      new Map([
        ['RELIANCE', ['HOLD', 'EXIT']],
        ['TCS', ['EXIT']],
      ]),
    );
    expect(batch.decisions.map((item) => `${item.symbol}:${item.action}`)).toEqual(['TCS:EXIT']);
    expect(dropped).toEqual([{ symbol: 'RELIANCE', action: 'BUY' }]);
  });
});

describe('decision prompts', () => {
  it('includes per-symbol opts in the user payload', () => {
    const messages = buildDecisionMessages(
      '2026-08-22T15:00:00+05:30',
      ['RELIANCE'],
      [
        {
          ts: '2026-08-22T09:30:00.000Z',
          instruments: [{ tradingsymbol: 'RELIANCE', lastPrice: 1400 }],
        },
      ],
      [{ symbol: 'RELIANCE', last: 'BUY', allowed: ['HOLD', 'EXIT'] }],
    );
    expect(messages[0]?.content).toContain('do not force BUY');
    expect(messages[0]?.content).toContain('pb[]');
    const payload = JSON.parse(messages[1]?.content ?? '{}') as {
      allowed: Array<{ s: string; last: string; opts: string[] }>;
      pb: unknown[];
    };
    expect(payload.allowed).toEqual([{ s: 'RELIANCE', last: 'BUY', opts: ['HOLD', 'SELL'] }]);
    expect(payload.pb).toEqual([]);
  });
});

describe('persistDecisions', () => {
  beforeEach(() => {
    createMany.mockClear();
  });

  it('writes BUY/HOLD/EXIT rows with executed forced false', async () => {
    const count = await persistDecisions({
      asOf: new Date('2026-08-21T10:15:00.000Z'),
      batch: {
        decisions: [{ symbol: 'RELIANCE', action: 'BUY', rationale: 'news + quote' }],
      },
      lastPriceBySymbol: { RELIANCE: 1400.5 },
      tokenBySymbol: { RELIANCE: 738561 },
    });

    expect(count).toBe(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          symbol: 'RELIANCE',
          action: 'BUY',
          buyPrice: '1400.5000',
          currentPrice: '1400.5000',
          instrumentToken: 738561,
          executed: false,
          executionBlockedReason: LLM_EXECUTION_BLOCKED_REASON,
        }),
      ],
    });
    expect(createMany.mock.calls[0]?.[0]?.data[0]).not.toHaveProperty('sellPrice');
    expect(createMany.mock.calls[0]?.[0]?.data[0]).toMatchObject({
      promptHash: '',
      rawCompletion: '',
      marketSnapshot: {},
    });
  });

  it('writes the tuuid on BUY/HOLD/EXIT rows but never on SKIP', async () => {
    const tuuid = '6f1c2a4e-0b7d-4c1e-9a52-3d8e7f6a1b20';
    for (const action of ['BUY', 'HOLD', 'EXIT', 'SKIP'] as const) {
      await persistDecisions({
        asOf: new Date('2026-08-21T10:15:00.000Z'),
        batch: { decisions: [{ symbol: 'NIFTY26OCT25000CE', action, rationale: 'test' }] },
        tuuidBySymbol: { NIFTY26OCT25000CE: tuuid },
      });
    }
    const rows = createMany.mock.calls.map((call) => call[0]?.data[0] as Record<string, unknown>);
    expect(rows.slice(0, 3).map((row) => row.tuuid)).toEqual([tuuid, tuuid, tuuid]);
    expect(rows[3]).toMatchObject({ action: 'SKIP' });
    expect(rows[3]).not.toHaveProperty('tuuid');
  });

  it('stores sellPrice on EXIT and carries the prior buyPrice', () => {
    expect(pricesForDecision('BUY', 100.5, null)).toEqual({
      buyPrice: '100.5000',
      sellPrice: null,
    });
    expect(pricesForDecision('HOLD', 110, '100.5000')).toEqual({
      buyPrice: '100.5000',
      sellPrice: null,
    });
    expect(pricesForDecision('SKIP', 110, null)).toEqual({ buyPrice: null, sellPrice: null });
    expect(pricesForDecision('EXIT', 99.25, '100.5000')).toEqual({
      buyPrice: '100.5000',
      sellPrice: '99.2500',
    });
  });
});

describe('lastPricesFromSnapshots', () => {
  it('uses the newest lastPrice per symbol', () => {
    const prices = lastPricesFromSnapshots(
      [
        {
          ts: '2026-08-21T10:00:00.000Z',
          instruments: [{ tradingsymbol: 'RELIANCE', lastPrice: 1390 }],
        },
        {
          ts: '2026-08-21T10:15:00.000Z',
          instruments: [{ tradingsymbol: 'RELIANCE', lastPrice: 1400.5 }],
        },
      ],
      ['RELIANCE'],
    );
    expect(prices.RELIANCE).toBe(1400.5);
  });
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type StoredRow = Record<string, unknown> & {
  marketSnapshot: {
    trigger?: string;
    exit?: { reason: string };
    readings?: Array<{
      index: string;
      chart?: { atr: number } | null;
      trendDay?: { side: string; flaggedAtMinute: number; reasons: string[] } | null;
    }>;
    entry?: {
      plan?: {
        stopSpot: number;
        premiumStop: number;
        maxLossInr: number;
        lockPrice: number;
        targetPrice?: number | null;
      };
    };
    position?: { stopSpot?: number | null; premiumStop?: number | null };
  };
};

function storedRows(): StoredRow[] {
  return createMany.mock.calls.map((call) => call[0]?.data[0] as StoredRow);
}

/** Answers the store's reads from the rows stored so far, as the database does on a restart. */
function readStoredRows() {
  const table = storedRows().map((row) => ({ tuuid: null, ...row, decidedAt: row.asOf as Date }));
  const query = (args: { where?: Record<string, unknown>; orderBy?: unknown }) => {
    const found = table.filter((row) =>
      Object.entries(args.where ?? {}).every(([key, wanted]) => {
        const value = (row as Record<string, unknown>)[key];
        if (key === 'simulated') {
          return wanted === false;
        }
        if (key === 'decidedAt') {
          const { gte, lte } = wanted as { gte?: Date; lte?: Date };
          return (!gte || row.decidedAt >= gte) && (!lte || row.decidedAt <= lte);
        }
        return value === wanted;
      }),
    );
    return JSON.stringify(args.orderBy ?? '').includes('desc') ? found.reverse() : found;
  };
  findFirst.mockImplementation(async (args) => query(args)[0] ?? null);
  findMany.mockImplementation(async (args) => query(args));
}

const NIFTY_TOKEN = 256265;

/**
 * Kite's 1-minute candles with NIFTY turning `down` from these highs and `up` from these lows, one a
 * day from 12 October on. Other instruments have none.
 */
const niftyTurned = ({ down = [], up = [] }: { down?: number[]; up?: number[] }) => {
  const turns = [
    ...down.map((price) => ({ price, before: price - 150 })),
    ...up.map((price) => ({ price, before: price + 150 })),
  ];
  const bars = turns.flatMap(({ price, before }, index) =>
    turningDay(`2026-10-${12 + index}`, before, price, before),
  );
  return async (token: number, from: string): Promise<object[]> =>
    token === NIFTY_TOKEN
      ? bars.filter((bar) => bar.t >= ist(from.slice(0, 10), '00:00').toISOString())
      : [];
};

/**
 * Biggest option open interest: resistance at 25,250 (`setCallWall` moves it) and support at
 * 24,750, away from spot.
 */
const PUT_WALL_KEY = 'NFO:NIFTY26OCT24750PE';

/**
 * The strike the scenario buys: the top-ranked one, closest to delta 0.40. These trade-flow tests
 * keep that pick (`botTargetPremium: null`); the ₹300 pick has its own tests.
 */
const BOUGHT = 'NIFTY26OCT25100CE';

/**
 * A NIFTY uptrend on 2026-10-21 where the rules BUY the top-ranked call, 25,100 CE.
 * `setOptionPriceFactor` scales every option quote; `setBoughtPrice` scales them so the bought
 * call last traded at that price. The AI model (`completeJson`) must never be asked.
 */
async function optionsAdvisorScenario(
  options: {
    params?: StrategyParams;
    siren?: { play: (kind: 'BUY' | 'EXIT') => Promise<number> };
    analystLevels?: AnalystLevels;
  } = {},
) {
  const { LlmTradeAdvisorService } = await import('../src/llm/LlmTradeAdvisorService.js');
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const futuresBars = uptrendFuturesBars({
    yesterday: '2026-10-20',
    today: '2026-10-21',
    startPrice: 24_400,
  });
  const futuresPrice = futuresBars.at(-1)!.c;
  const strikes = Array.from({ length: 11 }, (_, index) => 24_750 + index * 50);
  const nfoRows = [
    {
      instrument_token: 9001,
      tradingsymbol: 'NIFTY26OCTFUT',
      name: 'NIFTY',
      expiry: '2026-10-27',
      instrument_type: 'FUT',
      lot_size: 65,
    },
    ...strikes.flatMap((strike) =>
      (['CE', 'PE'] as const).map((side) => ({
        instrument_token: strike * 10 + (side === 'CE' ? 1 : 2),
        tradingsymbol: `NIFTY26OCT${strike}${side}`,
        name: 'NIFTY',
        expiry: '2026-10-27',
        strike,
        instrument_type: side,
        lot_size: 65,
      })),
    ),
  ];
  const optionPrice = (symbol: string) => {
    const [, strike, side] = symbol.match(/(\d{5})(CE|PE)$/) ?? [];
    return Number(
      blackScholesPrice(25_000, Number(strike), 6 / 365, 0.065, 0.12, side as 'CE' | 'PE').toFixed(
        2,
      ),
    );
  };
  let optionPriceFactor = 1;
  let niftySpot = 25_000;
  // Futures minus today's average price: positive is above VWAP.
  let futuresOverVwap = 5;
  // India VIX change since yesterday's close, %: +1 is a normal day for the VWAP rider.
  let vixPct = 1;
  // NIFTY's open (yesterday's close is 25,000): 25,150 is a 0.6% gap up.
  let niftyOpen = 25_150;
  let callWallKey = 'NFO:NIFTY26OCT25250CE';
  // A strike whose open interest is missing from the quotes (0).
  let missingOiKey: string | null = null;
  const getQuotes = vi.fn(async (keys: string[]) => {
    const quotes: Record<string, object> = {};
    for (const key of keys) {
      const base = {
        volume: 40_000,
        oi: 0,
        open: null,
        prevClose: null,
        vwap: null,
        bid: null,
        ask: null,
      };
      if (key === 'NSE:NIFTY 50') {
        quotes[key] = { ...base, lastPrice: niftySpot, open: niftyOpen, prevClose: 25_000 };
      } else if (key === 'NFO:NIFTY26OCTFUT') {
        quotes[key] = {
          ...base,
          lastPrice: futuresPrice,
          // Just above today's average price: the trend has come back to value (a pullback).
          vwap: futuresPrice - futuresOverVwap,
          oi: 10_000_000,
        };
      } else if (key.startsWith('NFO:NIFTY26OCT')) {
        const price = Number((optionPrice(key) * optionPriceFactor).toFixed(2));
        quotes[key] = {
          ...base,
          lastPrice: price,
          bid: price - 0.1,
          ask: price + 0.1,
          oi:
            key === missingOiKey
              ? 0
              : key === callWallKey || key === PUT_WALL_KEY
                ? 6_000_000
                : 2_000_000,
        };
      } else if (key === 'NSE:INDIA VIX') {
        quotes[key] = { ...base, lastPrice: 100 * (1 + vixPct / 100), prevClose: 100 };
      } else if (key.startsWith('NSE:')) {
        quotes[key] = { ...base, lastPrice: 101, prevClose: 100 };
      }
    }
    return quotes;
  });
  const completeJson = vi.fn().mockResolvedValue({
    text: '{"symbol":"NIFTY26OCT25000CE","reason":"Closest to the current price with a tight spread."}',
    parsed: {
      symbol: 'NIFTY26OCT25000CE',
      reason: 'Closest to the current price with a tight spread.',
    },
  });
  const fetchIndexNews = vi.fn().mockResolvedValue([]);
  const getFiveMinuteCandles = vi.fn().mockResolvedValue(futuresBars);
  // The bought option's 1-minute candles, read by the stop-loss order.
  const getMinuteCandles = vi.fn().mockResolvedValue([] as object[]);
  const advisor = new LlmTradeAdvisorService({
    llm: { completeJson, getModel: () => 'test-model' } as never,
    news: { fetchIndexNews } as never,
    kite: {
      getQuotes,
      getDayInstruments: vi.fn(async (exchange: string) => (exchange === 'NFO' ? nfoRows : [])),
      getFiveMinuteCandles,
      getMinuteCandles,
      getDailyCandles: vi.fn().mockResolvedValue([]),
    } as never,
    logger,
    params: options.params ?? { ...DEFAULT_STRATEGY, botTargetPremium: null },
    ...(options.siren ? { siren: options.siren } : {}),
    ...(options.analystLevels ? { analystLevels: options.analystLevels } : {}),
  });
  return {
    advisor,
    completeJson,
    fetchIndexNews,
    getFiveMinuteCandles,
    getMinuteCandles,
    logger,
    optionPrice,
    setOptionPriceFactor: (factor: number) => {
      optionPriceFactor = factor;
    },
    setBoughtPrice: (price: number) => {
      optionPriceFactor = price / optionPrice(BOUGHT);
    },
    setNiftySpot: (spot: number) => {
      niftySpot = spot;
    },
    setFuturesOverVwap: (points: number) => {
      futuresOverVwap = points;
    },
    setVixPct: (pct: number) => {
      vixPct = pct;
    },
    setNiftyOpen: (open: number) => {
      niftyOpen = open;
    },
    setCallWall: (strike: number) => {
      callWallKey = `NFO:NIFTY26OCT${strike}CE`;
    },
    setMissingOi: (symbol: string | null) => {
      missingOiKey = symbol === null ? null : `NFO:${symbol}`;
    },
  };
}

describe('LlmTradeAdvisorService safety', () => {
  it('does not place orders or auto-start a market-data session', async () => {
    const loopFiles = [
      '../src/llm/LlmTradeAdvisorService.ts',
      '../src/services/LiveMarketFeed.ts',
    ];
    for (const file of loopFiles) {
      const source = await readFile(
        path.join(path.dirname(fileURLToPath(import.meta.url)), file),
        'utf8',
      );
      expect(source).not.toMatch(/placeLimitOrder/);
      expect(source).not.toMatch(/PaperBroker/);
      expect(source).not.toMatch(/sessionService\.start/);
      expect(source).not.toMatch(/maybeStartMarketDataSession/);
    }
  });

  it('does not auto-start the decision loop in main()', async () => {
    const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/server.ts');
    const source = await readFile(sourcePath, 'utf8');
    const mainBlock = source.slice(source.indexOf('async function main()'));
    expect(mainBlock).not.toMatch(/startDecisionLoop/);
    expect(source).toContain("'/api/v1/llm/decisions/start'");
    expect(source).toContain("'/api/v1/llm/decisions/stop'");
  });

  it('rejects a second start and allows stop while idle', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ist('2026-10-24', '11:00'));
    try {
      const { LlmTradeAdvisorService } = await import('../src/llm/LlmTradeAdvisorService.js');
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const getQuotes = vi.fn().mockResolvedValue({});
      const advisor = new LlmTradeAdvisorService({
        llm: {} as never,
        news: { fetchIndexNews: vi.fn().mockResolvedValue([]) } as never,
        kite: { getQuotes } as never,
        logger,
      });

      expect(advisor.getDecisionLoopStatus().running).toBe(false);
      expect(advisor.stop().running).toBe(false);

      const started = await advisor.startDecisionLoop(['NIFTY']);
      expect(started.running).toBe(true);
      expect(getQuotes).not.toHaveBeenCalled();
      await expect(advisor.startDecisionLoop(['NIFTY'])).rejects.toThrow(/already running/);

      advisor.stop();
      expect(advisor.isDecisionLoopRunning()).toBe(false);
      expect(createMany).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores a rules-based BUY of the top-ranked strike with a plain-English rationale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
    try {
      createMany.mockClear();
      const { advisor, completeJson, logger, optionPrice } = await optionsAdvisorScenario();

      const started = await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();

      expect(started).toMatchObject({
        running: true,
        book: 'options',
        includedSymbols: [BOUGHT],
      });
      expect(completeJson).not.toHaveBeenCalled();
      const stored = createMany.mock.calls[0]?.[0]?.data[0] as Record<string, unknown> & {
        marketSnapshot: {
          schema: string;
          entry: { pickedBy: string };
          position: { lotSize: number };
        };
      };
      const ask = optionPrice(BOUGHT) + 0.1;
      expect(stored).toMatchObject({
        symbol: BOUGHT,
        action: 'BUY',
        buyPrice: ask.toFixed(4),
        executed: false,
      });
      expect(stored).not.toHaveProperty('model');
      expect(stored.marketSnapshot).toMatchObject({
        schema: 'rules-v1',
        entry: { pickedBy: 'top-ranked' },
        position: { lotSize: 65 },
      });
      expect(stored.rationale).toEqual(
        expect.stringContaining('Bought 1 lot (65 units) of NIFTY 25,100 Call'),
      );
      expect(stored.rationale).toContain('It was the best-ranked of');
      // NIFTY's expiry dates are read from the listed contracts when the first cycle runs.
      expect(logger.info).toHaveBeenCalledWith(
        {
          date: '2026-10-21',
          expiries: [
            {
              index: 'NIFTY',
              nextExpiry: '2026-10-27',
              expiryToday: false,
              tradingExpiry: '2026-10-27',
            },
          ],
        },
        'Checked expiry dates for the selected indexes from the exchange instrument list.',
      );
      expect(stored.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
      // The chart plan: a stop under the setup, a loss within ₹15 a unit, the ₹10 lock.
      const plan = (stored.marketSnapshot as StoredRow['marketSnapshot']).entry?.plan;
      expect(plan?.lockPrice).toBeCloseTo(ask + 10, 2);
      // No target sell: the lock ratchets up instead.
      expect(plan?.targetPrice).toBeNull();
      // The fixed stop: what 28 NIFTY points cost this option (it moves 0.43 with NIFTY).
      expect(ask - (plan?.premiumStop ?? 0)).toBeCloseTo(28 * 0.43, 0);
      expect(plan?.premiumStop).toBeLessThan(ask);
      expect(plan?.premiumStop).toBeGreaterThanOrEqual(ask - 15);
      expect(plan?.maxLossInr).toBeLessThan(15 * 65 + 100);
      expect(stored.rationale).toContain('a planned loss of about ₹');
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'BUY',
          stopSpot: plan?.stopSpot,
          premiumStop: plan?.premiumStop,
          lockPrice: plan?.lockPrice,
          maxLossInr: plan?.maxLossInr,
        }),
        'Stored rules-based BUY without executing.',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LlmTradeAdvisorService one open trade at a time', () => {
  beforeEach(() => {
    createMany.mockClear();
    findFirst.mockReset().mockResolvedValue(null);
    findMany.mockReset().mockResolvedValue([]);
  });

  it('blocks a BUY while a trade is open, keeps one tuuid from BUY to SELL, then allows a new BUY', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const {
        advisor,
        completeJson,
        fetchIndexNews,
        getFiveMinuteCandles,
        setBoughtPrice,
        setOptionPriceFactor,
      } = await optionsAdvisorScenario();
      const started = await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();

      const [buy] = storedRows();
      expect(buy).toMatchObject({ action: 'BUY', symbol: BOUGHT });
      expect(buy?.tuuid).toMatch(UUID);
      expect(started.tuuid).toBe(buy?.tuuid);

      // Entry signals are unchanged, but the open trade only gets a HOLD.
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(storedRows()[1]).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
      expect(storedRows().filter((row) => row.action === 'BUY')).toHaveLength(1);

      // A ₹12 fall triggers the stop-loss order: SELL (stored as EXIT) with the same tuuid.
      setBoughtPrice(Number(buy?.buyPrice) - 12);
      vi.setSystemTime(ist('2026-10-21', '10:32'));
      await advisor.runDecisionCycle();
      expect(storedRows()[2]).toMatchObject({ action: 'EXIT', tuuid: buy?.tuuid });
      expect(advisor.getDecisionLoopStatus().tuuid).toBeNull();

      // Flat again but inside the 30-minute cooldown after the SELL: no BUY yet.
      setOptionPriceFactor(1);
      vi.setSystemTime(ist('2026-10-21', '10:33'));
      await advisor.runDecisionCycle();
      expect(storedRows()[3]).toMatchObject({
        action: 'SKIP',
        marketSnapshot: { blockedBy: expect.arrayContaining(['cooldown']) },
      });

      // After the cooldown and the 11:00–11:29 entry break, the next cycle may BUY, under a new tuuid.
      vi.setSystemTime(ist('2026-10-21', '11:30'));
      await advisor.runDecisionCycle();
      const rebuy = storedRows()[4];
      expect(rebuy).toMatchObject({ action: 'BUY' });
      expect(rebuy?.tuuid).toMatch(UUID);
      expect(rebuy?.tuuid).not.toBe(buy?.tuuid);
      // Neither BUY asked the AI model.
      expect(completeJson).not.toHaveBeenCalled();

      // Caches: today's rows for the daily limits are read from the DB once; after the first
      // cycle only today's futures bars are fetched; macro news is re-fetched after 15 minutes.
      expect(findMany).toHaveBeenCalledTimes(1);
      const barsFrom = getFiveMinuteCandles.mock.calls.map((call) => call[1] as string);
      expect(barsFrom[0]?.startsWith('2026-10-14')).toBe(true);
      expect(barsFrom.slice(1).every((from) => from === '2026-10-21 00:00:00')).toBe(true);
      const macroCalls = fetchIndexNews.mock.calls.filter((call) =>
        (call[0] as Array<{ symbol: string }>).some((query) => query.symbol === 'GLOBAL'),
      );
      expect(macroCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only HOLDs or EXITs the open trade, analysing just its index, until it is sold', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice, setOptionPriceFactor } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY', 'BANKNIFTY']);
      advisor.stop();
      const [buy] = storedRows();
      expect(buy).toMatchObject({ action: 'BUY', symbol: BOUGHT });

      // In profit (+8%, short of the ₹10 lock), so no exit rule fires. 14:45 is after the last
      // entry time, where a flat book would store a SKIP; with the trade open it must be a HOLD.
      setOptionPriceFactor(1.08);
      for (const time of ['10:31', '12:00', '14:45']) {
        vi.setSystemTime(ist('2026-10-21', time));
        await advisor.runDecisionCycle();
      }
      setBoughtPrice(Number(buy?.buyPrice) - 12);
      vi.setSystemTime(ist('2026-10-21', '14:46'));
      await advisor.runDecisionCycle();

      const whileOpen = storedRows().slice(1);
      expect(whileOpen.map((row) => row.action)).toEqual(['HOLD', 'HOLD', 'HOLD', 'EXIT']);
      for (const row of whileOpen) {
        expect(row).toMatchObject({ symbol: buy?.symbol, tuuid: buy?.tuuid });
        if (row.action === 'HOLD') {
          expect(row.marketSnapshot.readings?.map((item) => item.index)).toEqual(['NIFTY']);
        }
      }

      // Sold: the next cycle is flat again and may SKIP.
      vi.setSystemTime(ist('2026-10-21', '14:50'));
      await advisor.runDecisionCycle();
      expect(storedRows().at(-1)).toMatchObject({ action: 'SKIP', symbol: 'NIFTY26OCTFUT' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sounds the siren once on the BUY and once on the EXIT, never on HOLD or SKIP', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const siren = { play: vi.fn().mockResolvedValue(3) };
      const { advisor, setBoughtPrice, setOptionPriceFactor } = await optionsAdvisorScenario({
        siren,
      });
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      expect(storedRows()[0]).toMatchObject({ action: 'BUY' });
      expect(siren.play.mock.calls).toEqual([['BUY']]);

      setOptionPriceFactor(1.08);
      vi.setSystemTime(ist('2026-10-21', '10:35'));
      await advisor.runDecisionCycle();
      expect(storedRows()[1]).toMatchObject({ action: 'HOLD' });
      expect(siren.play).toHaveBeenCalledTimes(1);

      setBoughtPrice(Number(storedRows()[0]?.buyPrice) - 12);
      vi.setSystemTime(ist('2026-10-21', '10:40'));
      await advisor.runDecisionCycle();
      expect(storedRows()[2]).toMatchObject({ action: 'EXIT' });
      expect(siren.play.mock.calls).toEqual([['BUY'], ['EXIT']]);

      // Flat inside the cooldown: a SKIP, and no siren.
      vi.setSystemTime(ist('2026-10-21', '10:45'));
      await advisor.runDecisionCycle();
      expect(storedRows()[3]).toMatchObject({ action: 'SKIP' });
      expect(siren.play).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps replays silent: the simulator never gets a siren', async () => {
    const source = await readFile(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        '../src/simulation/SimulationService.ts',
      ),
      'utf8',
    );
    expect(source).not.toMatch(/siren/i);
  });

  it('triggers the stop-loss order on a trade at the stop and sells at the bid', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const entry = Number(storedRows()[0]?.buyPrice);
      const stop = storedRows()[0]?.marketSnapshot.entry?.plan?.premiumStop ?? NaN;
      expect(stop).toBeLessThan(entry);
      // Last trade 0.05 above the stop: the order rests, though the bid is already under it.
      setBoughtPrice(stop + 0.05);
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(storedRows()[1]).toMatchObject({ action: 'HOLD' });
      // A trade at the stop triggers it; the sale gets the bid, 0.10 lower.
      setBoughtPrice(stop);
      vi.setSystemTime(ist('2026-10-21', '10:32'));
      await advisor.runDecisionCycle();
      const exit = storedRows()[2];
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'stop-loss', priceSource: 'stop-order' } },
      });
      expect(Number(exit?.sellPrice)).toBeCloseTo(stop - 0.1, 2);
      expect(exit?.rationale).toContain('the stop-loss order sold it at the next price');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells at the stop when the option traded through it between two checks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, getMinuteCandles, setBoughtPrice } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const stop = storedRows()[0]?.marketSnapshot.entry?.plan?.premiumStop ?? NaN;
      // The 10:31 candle dipped ₹2 under the stop; by the next check the price is back above it.
      getMinuteCandles.mockResolvedValue([
        {
          t: ist('2026-10-21', '10:31').toISOString(),
          o: stop + 3,
          h: stop + 3,
          l: stop - 2,
          c: stop + 2,
          v: 5_000,
        },
      ]);
      setBoughtPrice(stop + 2);
      vi.setSystemTime(ist('2026-10-21', '10:33'));
      await advisor.runDecisionCycle();
      const exit = storedRows()[1];
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'stop-loss', priceSource: 'stop-order' } },
      });
      // One tick under the stop, less the 0.10 gap to the bid.
      expect(Number(exit?.sellPrice)).toBeCloseTo(stop - 0.15, 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the stop-loss order unfilled under its ₹5 limit, then re-prices it to the bid', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const stop = storedRows()[0]?.marketSnapshot.entry?.plan?.premiumStop ?? NaN;
      // The price gapped ₹8 under the stop, past the limit ₹5 under it: nothing is sold yet.
      setBoughtPrice(stop - 8);
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(storedRows()).toHaveLength(1);
      // Five seconds later the order is re-priced to the bid and sells there.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:31').getTime() + 5_000));
      await advisor.runDecisionCycle();
      const exit = storedRows()[1];
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'stop-loss' } },
      });
      expect(Number(exit?.sellPrice)).toBeCloseTo(stop - 8.1, 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells when NIFTY breaks the chart stop under the setup candles', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // After 10:30, when the trend-day check has ended: the usual stop under the setup candles.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:35').getTime() + 20_000));
      const { advisor, setNiftySpot } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const stopSpot = storedRows()[0]?.marketSnapshot.entry?.plan?.stopSpot ?? NaN;
      // Under the low of the last two 5-minute candles by a quarter of a normal swing.
      expect(stopSpot).toBeCloseTo(24_982.72, 1);
      expect(storedRows()[0]?.rationale).toContain('or we sell earlier if NIFTY falls below 24,983');

      setNiftySpot(24_984);
      vi.setSystemTime(ist('2026-10-21', '10:36'));
      await advisor.runDecisionCycle();
      setNiftySpot(24_982);
      vi.setSystemTime(ist('2026-10-21', '10:37'));
      await advisor.runDecisionCycle();

      expect(storedRows().slice(1).map((row) => row.action)).toEqual(['HOLD', 'EXIT']);
      expect(storedRows()[2]?.marketSnapshot.exit?.reason).toBe('chart-stop');
      expect(storedRows()[2]?.rationale).toContain('NIFTY fell below 24,983');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the planned stops of a trade restored after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const first = await optionsAdvisorScenario();
      await first.advisor.startDecisionLoop(['NIFTY']);
      first.advisor.stop();
      const [buy] = storedRows();
      const plan = buy?.marketSnapshot.entry?.plan;
      expect(plan).toBeDefined();
      // The next start finds that BUY still open.
      findFirst
        .mockResolvedValueOnce({
          symbol: buy?.symbol,
          action: 'BUY',
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          decidedAt: ist('2026-10-21', '10:30'),
          currentPrice: Number(buy?.buyPrice),
          tuuid: buy?.tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-21', '10:30'),
          decidedAt: ist('2026-10-21', '10:30'),
          buyPrice: Number(buy?.buyPrice),
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          tuuid: buy?.tuuid,
        });
      vi.setSystemTime(new Date(ist('2026-10-21', '10:35').getTime() + 20_000));
      const second = await optionsAdvisorScenario();
      await second.advisor.startDecisionLoop(['NIFTY']);
      second.advisor.stop();
      expect(storedRows().at(-1)).toMatchObject({
        action: 'HOLD',
        tuuid: buy?.tuuid,
        marketSnapshot: { position: { stopSpot: plan?.stopSpot, premiumStop: plan?.premiumStop } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the trend day for the rest of the day, also after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 10:30: a steady climb with every breadth stock up is flagged a trend day upward.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const first = await optionsAdvisorScenario();
      await first.advisor.startDecisionLoop(['NIFTY']);
      first.advisor.stop();
      const [buy] = storedRows();
      const trendDay = buy?.marketSnapshot.readings?.[0]?.trendDay;
      expect(trendDay).toMatchObject({ side: 'CE', flaggedAtMinute: 10 * 60 + 30 });

      // 10:45, after the check has ended: a restarted bot reads it back from today's decisions.
      findMany.mockResolvedValue([
        {
          action: 'BUY',
          decidedAt: ist('2026-10-21', '10:30'),
          symbol: buy?.symbol,
          tuuid: buy?.tuuid,
          buyPrice: Number(buy?.buyPrice),
          sellPrice: null,
          marketSnapshot: buy?.marketSnapshot,
        },
      ]);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:45').getTime() + 20_000));
      const second = await optionsAdvisorScenario();
      await second.advisor.startDecisionLoop(['NIFTY']);
      second.advisor.stop();
      expect(storedRows().at(-1)?.marketSnapshot.readings?.[0]?.trendDay).toEqual(trendDay);

      // Without that stored decision, 10:45 is too late to flag the day.
      findMany.mockResolvedValue([]);
      const third = await optionsAdvisorScenario();
      await third.advisor.startDecisionLoop(['NIFTY']);
      third.advisor.stop();
      expect(storedRows().at(-1)?.marketSnapshot.readings?.[0]?.trendDay).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('raises the chart stop under a new swing low and sells when NIFTY breaks it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // After 10:30, when the trend-day check has ended: the usual stop under the setup candles.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:35').getTime() + 20_000));
      const { advisor, getFiveMinuteCandles, setNiftySpot } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const initial = storedRows()[0]?.marketSnapshot.entry?.plan?.stopSpot ?? NaN;

      // After the buy: two higher candles, a dip to a higher low (24,664), then two more higher
      // candles that confirm it as a swing low.
      const before = uptrendFuturesBars({
        yesterday: '2026-10-20',
        today: '2026-10-21',
        startPrice: 24_400,
      });
      getFiveMinuteCandles.mockResolvedValue([
        ...before,
        ...fiveMinuteBars('2026-10-21', '10:30', [
          [24_670, 24_692, 24_668, 24_690],
          [24_690, 24_702, 24_688, 24_700],
          [24_700, 24_702, 24_664, 24_668],
          [24_668, 24_682, 24_666, 24_680],
          [24_680, 24_694, 24_678, 24_692],
        ]),
      ]);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:55').getTime() + 20_000));
      await advisor.runDecisionCycle();
      const hold = storedRows()[1];
      expect(hold?.action).toBe('HOLD');
      const atr = hold?.marketSnapshot.readings?.[0]?.chart?.atr ?? NaN;
      // Futures trade 330 under spot here: 24,664 on futures is 24,994 on NIFTY.
      const trailed = hold?.marketSnapshot.position?.stopSpot ?? NaN;
      expect(trailed).toBeGreaterThan(initial);
      expect(trailed).toBeCloseTo(24_664 + 330 - 0.25 * atr, 1);

      setNiftySpot(Math.floor(trailed));
      vi.setSystemTime(ist('2026-10-21', '10:56'));
      await advisor.runDecisionCycle();
      expect(storedRows()[2]).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'chart-stop' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps trading after a smaller win, below the ₹1,500 day target', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setOptionPriceFactor } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      // +13% is about +₹15.6 on the ₹119.94 option: the stop-loss order moves to ₹5 above the
      // buy price and the trade is held.
      setOptionPriceFactor(1.13);
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(storedRows()[1]).toMatchObject({
        action: 'HOLD',
        marketSnapshot: { position: { profitLockPrice: expect.any(Number) } },
      });
      // Back to +2% (about +₹3): it slips through the stop and is sold, a small win after charges.
      setOptionPriceFactor(1.02);
      vi.setSystemTime(ist('2026-10-21', '10:32'));
      await advisor.runDecisionCycle();
      expect(storedRows()[2]?.marketSnapshot.exit?.reason).toBe('profit-lock');
      setOptionPriceFactor(1);
      vi.setSystemTime(ist('2026-10-21', '11:30'));
      await advisor.runDecisionCycle();
      expect(storedRows()[3]).toMatchObject({ action: 'BUY' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps buying after a big win: there is no day-profit lock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice, setOptionPriceFactor } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const entry = Number(storedRows()[0]?.buyPrice);

      // A +₹46 jump moves the lock to +₹45; it is not sold at a target.
      setBoughtPrice(entry + 46);
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(storedRows()[1]).toMatchObject({ action: 'HOLD' });
      // Back to +₹31: through the lock, sold for about ₹1,900 after charges.
      setBoughtPrice(entry + 31);
      vi.setSystemTime(ist('2026-10-21', '10:32'));
      await advisor.runDecisionCycle();
      const exit = storedRows()[2];
      expect(exit?.marketSnapshot.exit?.reason).toBe('profit-lock');
      expect(Number(exit?.sellPrice) - Number(exit?.buyPrice)).toBeGreaterThan(25);

      // Past the cool-down the same market buys again, though the day is up over ₹1,500 (the
      // day-profit lock is off since 2026-11-23).
      setOptionPriceFactor(1);
      vi.setSystemTime(ist('2026-10-21', '11:30'));
      await advisor.runDecisionCycle();
      expect(storedRows().at(-1)).toMatchObject({ action: 'BUY' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reviews an open trade every 5 minutes, watching only the stop-loss order in between', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    // setImmediate stays real, so each step lets the cycle's promise chain settle.
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    let stop: (() => unknown) | undefined;
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice, setOptionPriceFactor } = await optionsAdvisorScenario();
      stop = () => advisor.stop();
      const started = await advisor.startDecisionLoop(['NIFTY']);
      expect(started).toMatchObject({ decisionIntervalMinutes: 5, currentIntervalMinutes: 5 });
      expect(storedRows().map((row) => row.action)).toEqual(['BUY']);
      const entry = Number(storedRows()[0]?.buyPrice);

      // A +₹15 spike and its fall back between reviews: the monitor watches only the stop-loss
      // order, so neither the ratchet nor any other rule sells, and no review row is stored yet.
      setBoughtPrice(entry + 15);
      await advance(60_000);
      setOptionPriceFactor(1);
      await advance(60_000);
      expect(storedRows().map((row) => row.action)).toEqual(['BUY']);

      // The next full review comes at the 10:35 slot.
      await advance(3 * 60_000);
      expect(storedRows()[1]).toMatchObject({
        action: 'HOLD',
        asOf: new Date(ist('2026-10-21', '10:35').getTime() + 20_000),
        marketSnapshot: { position: { profitLockPrice: null } },
      });

      // The 15-second monitor fills the stop-loss order placed at BUY, without waiting for 10:40.
      setBoughtPrice(entry - 12);
      await advance(15_000);
      expect(storedRows()[2]).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { trigger: 'monitor', exit: { reason: 'stop-loss' } },
      });
      expect(advisor.getDecisionLoopStatus().currentIntervalMinutes).toBe(5);

      // Flat again: the next row is the 10:40 SKIP.
      setOptionPriceFactor(1);
      await advance(5 * 60_000);
      expect(storedRows()).toHaveLength(4);
      expect(storedRows()[3]).toMatchObject({
        action: 'SKIP',
        asOf: new Date(ist('2026-10-21', '10:40').getTime() + 20_000),
      });
    } finally {
      stop?.();
      vi.useRealTimers();
    }
  });

  it('does not sell a bot trade on a low from before its profit lock was raised', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, getMinuteCandles, setBoughtPrice } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const buy = Number(storedRows()[0]?.buyPrice);
      // The 10:35 candle dipped ₹2 under the buy price, then ran to +₹12 before the review.
      getMinuteCandles.mockResolvedValue([
        {
          t: ist('2026-10-21', '10:35').toISOString(),
          o: buy + 1,
          h: buy + 12,
          l: buy - 2,
          c: buy + 12,
          v: 1_000,
        },
      ]);
      setBoughtPrice(buy + 12);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:35').getTime() + 21_000));
      await advisor.runDecisionCycle();
      vi.setSystemTime(new Date(ist('2026-10-21', '10:35').getTime() + 40_000));
      await advisor.runDecisionCycle();
      expect(storedRows().map((row) => row.action)).toEqual(['BUY', 'HOLD', 'HOLD']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-prices an unfilled stop-loss order to the bid 5 seconds after it triggered', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    let stop: (() => unknown) | undefined;
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice } = await optionsAdvisorScenario();
      stop = () => advisor.stop();
      await advisor.startDecisionLoop(['NIFTY']);
      const entry = Number(storedRows()[0]?.buyPrice);

      // A ₹20 gap down is past the order's limit (₹15 under the buy price): it stays unfilled.
      setBoughtPrice(entry - 20);
      await advance(15_000);
      expect(storedRows().map((row) => row.action)).toEqual(['BUY']);

      await advance(5_000);
      const exit = storedRows()[1];
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { trigger: 'monitor', exit: { reason: 'stop-loss' } },
      });
      expect(Number(exit?.sellPrice)).toBeCloseTo(entry - 20.1, 2);
    } finally {
      stop?.();
      vi.useRealTimers();
    }
  });

  it('stores SKIP rows without a tuuid', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // After the last entry time and before square-off: flat, so the cycle stores a SKIP.
      vi.setSystemTime(ist('2026-10-21', '14:45'));
      const { advisor, completeJson } = await optionsAdvisorScenario();
      await advisor.runDecisionCycle();

      const [skip] = storedRows();
      // Stored under the futures contract, never an option or the bare index name.
      expect(skip).toMatchObject({ action: 'SKIP', symbol: 'NIFTY26OCTFUT', instrumentToken: 9001 });
      expect(skip).not.toHaveProperty('tuuid');
      expect(skip?.marketSnapshot).toMatchObject({ leaning: { symbol: expect.stringMatching(/CE$/) } });
      expect(completeJson).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries the stored tuuid onto HOLDs of a restored trade', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(ist('2026-10-21', '10:35'));
      const { advisor, completeJson, optionPrice } = await optionsAdvisorScenario();
      const tuuid = '6f1c2a4e-0b7d-4c1e-9a52-3d8e7f6a1b20';
      const buyPrice = optionPrice('NIFTY26OCT25000CE') + 0.1;
      findFirst
        .mockResolvedValueOnce({
          symbol: 'NIFTY26OCT25000CE',
          action: 'BUY',
          instrumentToken: 250001,
          marketSnapshot: {},
          decidedAt: ist('2026-10-21', '10:30'),
          currentPrice: buyPrice,
          tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-21', '10:30'),
          decidedAt: ist('2026-10-21', '10:30'),
          buyPrice,
          instrumentToken: 250001,
          marketSnapshot: {},
          tuuid,
        });

      const started = await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();

      expect(started.tuuid).toBe(tuuid);
      expect(completeJson).not.toHaveBeenCalled();
      expect(storedRows()).toEqual([
        expect.objectContaining({ action: 'HOLD', symbol: 'NIFTY26OCT25000CE', tuuid }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a trade left open overnight at its own day's 3:15 PM price", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(ist('2026-10-21', '10:35'));
      const { advisor, getFiveMinuteCandles } = await optionsAdvisorScenario();
      const tuuid = '3b7d9e1f-2a4c-4e6b-8d0f-1a3c5e7b9d2f';
      findFirst
        .mockResolvedValueOnce({
          symbol: 'NIFTY26OCT25000CE',
          action: 'HOLD',
          instrumentToken: 250001,
          marketSnapshot: {},
          decidedAt: ist('2026-10-20', '11:40'),
          currentPrice: 118,
          tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-20', '11:35'),
          decidedAt: ist('2026-10-20', '11:35'),
          buyPrice: 120,
          instrumentToken: 250001,
          marketSnapshot: {},
          tuuid,
        });
      const bar = (time: string, close: number) => ({
        t: ist('2026-10-20', time).toISOString(),
        o: close,
        h: close,
        l: close,
        c: close,
        v: 1_000,
      });
      // The 15:10 bar closes at 3:15 PM; the 15:15 bar is after the square-off.
      getFiveMinuteCandles.mockResolvedValueOnce([
        bar('15:05', 131),
        bar('15:10', 133.5),
        bar('15:15', 135),
      ]);

      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();

      expect(getFiveMinuteCandles).toHaveBeenNthCalledWith(
        1,
        250001,
        '2026-10-20 14:45:00',
        '2026-10-20 15:15:00',
      );
      const [sell] = storedRows();
      expect(sell).toMatchObject({
        action: 'EXIT',
        symbol: 'NIFTY26OCT25000CE',
        tuuid,
        buyPrice: '120.0000',
        sellPrice: '133.5000',
        marketSnapshot: {
          trigger: 'startup',
          exit: { reason: 'stale-position', priceSource: 'square-off-candle' },
        },
      });
      expect(sell?.rationale).toContain('held for 220 minutes');
      expect(sell?.rationale).toContain('recorded at its 3:15 PM price on the day it was bought');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells an open trade it cannot restore before trading again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, logger } = await optionsAdvisorScenario();
      const tuuid = '0a9e8d7c-6b5a-4f3e-8d2c-1b0a9f8e7d6c';
      // A leftover stock BUY from the old equity loop: not an index option.
      findFirst
        .mockResolvedValueOnce({
          symbol: 'RELIANCE',
          action: 'BUY',
          instrumentToken: 738561,
          marketSnapshot: {},
          decidedAt: ist('2026-10-21', '09:45'),
          currentPrice: 1410,
          tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-21', '09:45'),
          decidedAt: ist('2026-10-21', '09:45'),
          buyPrice: 1400,
          instrumentToken: 738561,
          marketSnapshot: {},
          tuuid,
        });

      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();

      const [sell, buy] = storedRows();
      expect(sell).toMatchObject({
        action: 'EXIT',
        symbol: 'RELIANCE',
        tuuid,
        buyPrice: '1400.0000',
        sellPrice: '1410.0000',
        marketSnapshot: { trigger: 'startup', exit: { reason: 'unrestorable' } },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ symbol: 'RELIANCE', tuuid }),
        expect.stringContaining('could not be restored'),
      );
      expect(buy).toMatchObject({ action: 'BUY', symbol: BOUGHT });
      expect(buy?.tuuid).toMatch(UUID);
      expect(buy?.tuuid).not.toBe(tuuid);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LlmTradeAdvisorService bot's option nearest ₹300 (2026-12-09)", () => {
  beforeEach(() => {
    createMany.mockClear();
    findFirst.mockReset().mockResolvedValue(null);
    findMany.mockReset().mockResolvedValue([]);
  });

  it('buys the call priced nearest ₹300, its stop 28 NIFTY points away, and says so', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, optionPrice } = await optionsAdvisorScenario({ params: DEFAULT_STRATEGY });
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const stored = storedRows().find((row) => row.action === 'BUY') as StoredRow & {
        rationale: string;
        buyPrice: string;
        marketSnapshot: { entry: { pickerNote: string; plan: { premiumStop: number } } };
      };
      // 24,800 CE costs about ₹292, the nearest to ₹300; the delta pick bought 25,100 CE (₹120).
      const ask = optionPrice('NIFTY26OCT24800CE') + 0.1;
      expect(stored).toMatchObject({ symbol: 'NIFTY26OCT24800CE', buyPrice: ask.toFixed(4) });
      expect(stored.marketSnapshot.entry.pickerNote).toMatch(/the ask nearest ₹300\.$/);
      expect(stored.rationale).toContain('It was the option priced nearest ₹300.00 of the');
      expect(stored.rationale).toContain('Bought 1 lot (65 units) of NIFTY 24,800 Call');
      expect(stored.rationale).toContain('at ₹271.75 (about 28 NIFTY points away), a planned loss');
      expect(stored.marketSnapshot.entry.plan.premiumStop).toBeCloseTo(ask - 20.31, 2);
      expect(stored.rationale.length).toBeLessThanOrEqual(1200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LlmTradeAdvisorService analyst-level sale of bot trades (2026-12-09)', () => {
  // The week of 2026-10-19: a resistance zone at 25,100–25,200, above the 25,000 spot. Within
  // 0.15% of 25,100 starts at 25,062.35.
  const levels: AnalystLevels = {
    '2026-10-19': {
      source: 'test levels',
      resistance: [[25_100, 25_200]],
      support: [[24_600, 24_700]],
    },
  };
  type LevelRow = StoredRow & {
    rationale?: string;
    marketSnapshot: StoredRow['marketSnapshot'] & {
      entry?: { setup?: string; levelTarget?: object };
    };
  };
  const rows = () => storedRows() as LevelRow[];

  beforeEach(() => {
    createMany.mockClear();
    findFirst.mockReset().mockResolvedValue(null);
    findMany.mockReset().mockResolvedValue([]);
  });

  it('notes the zone at the BUY and sells there at a review, even with the profit lock armed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setBoughtPrice, setNiftySpot } = await optionsAdvisorScenario({
        analystLevels: levels,
      });
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const [buy] = rows();
      expect(buy).toMatchObject({ action: 'BUY', symbol: BOUGHT });
      expect(buy?.marketSnapshot.entry?.levelTarget).toEqual({
        kind: 'resistance',
        low: 25_100,
        high: 25_200,
        price: 25_100,
      });
      expect(buy?.rationale).toContain(
        'Also sold, whatever the option price, if NIFTY rises to 25,062, near the analyst resistance 25,100–25,200.',
      );
      // A long trend-day note is shortened before the level sentence, never the sentence itself.
      expect(buy?.rationale?.length).toBeLessThanOrEqual(1_200);
      expect(buy?.rationale?.endsWith('25,100–25,200.')).toBe(true);
      const entry = Number(buy?.buyPrice);

      // ₹12 up (the profit lock has armed) and NIFTY not yet within 0.15% of 25,100: HOLD.
      setBoughtPrice(entry + 12);
      setNiftySpot(25_055);
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(rows()[1]).toMatchObject({ action: 'HOLD' });

      // NIFTY at 25,070: sold for the level, not the profit lock.
      setNiftySpot(25_070);
      vi.setSystemTime(ist('2026-10-21', '10:32'));
      await advisor.runDecisionCycle();
      const exit = rows()[2];
      expect(exit).toMatchObject({
        action: 'EXIT',
        tuuid: buy?.tuuid,
        marketSnapshot: { trigger: 'cycle', exit: { reason: 'analyst-level' } },
      });
      expect(Number(exit?.sellPrice)).toBeGreaterThan(entry + 11);
      expect(exit?.rationale).toContain(
        'NIFTY reached the analyst resistance 25,100–25,200 that lay ahead when we bought, where rises often stall, so the trade was sold there as planned.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('watches the level every 15 seconds between reviews', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    let stop: (() => unknown) | undefined;
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setNiftySpot } = await optionsAdvisorScenario({ analystLevels: levels });
      stop = () => advisor.stop();
      await advisor.startDecisionLoop(['NIFTY']);
      expect(rows().map((row) => row.action)).toEqual(['BUY']);

      setNiftySpot(25_055);
      await advance(15_000);
      expect(rows().map((row) => row.action)).toEqual(['BUY']);

      setNiftySpot(25_070);
      await advance(15_000);
      expect(rows()[1]).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { trigger: 'monitor', exit: { reason: 'analyst-level' } },
      });
    } finally {
      stop?.();
      vi.useRealTimers();
    }
  });

  it('keeps the level of a trade restored after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const first = await optionsAdvisorScenario({ analystLevels: levels });
      await first.advisor.startDecisionLoop(['NIFTY']);
      first.advisor.stop();
      const [buy] = rows();
      expect(buy?.marketSnapshot.entry?.levelTarget).toBeDefined();
      findFirst
        .mockResolvedValueOnce({
          symbol: buy?.symbol,
          action: 'BUY',
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          decidedAt: ist('2026-10-21', '10:30'),
          currentPrice: Number(buy?.buyPrice),
          tuuid: buy?.tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-21', '10:30'),
          decidedAt: ist('2026-10-21', '10:30'),
          buyPrice: Number(buy?.buyPrice),
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          tuuid: buy?.tuuid,
        });
      // The new start has no levels of its own: the zone comes from the stored BUY.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:35').getTime() + 20_000));
      const second = await optionsAdvisorScenario();
      second.setNiftySpot(25_070);
      await second.advisor.startDecisionLoop(['NIFTY']);
      second.advisor.stop();
      expect(rows().at(-1)).toMatchObject({
        action: 'EXIT',
        tuuid: buy?.tuuid,
        marketSnapshot: { exit: { reason: 'analyst-level' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is off with analystLevelExit null: no zone noted, no level sale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setNiftySpot } = await optionsAdvisorScenario({
        analystLevels: levels,
        params: { ...DEFAULT_STRATEGY, analystLevelExit: null },
      });
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const [buy] = rows();
      expect(buy).toMatchObject({ action: 'BUY' });
      expect(buy?.marketSnapshot.entry?.levelTarget).toBeUndefined();
      expect(buy?.rationale).not.toContain('Also sold, whatever the option price');
      setNiftySpot(25_070);
      vi.setSystemTime(ist('2026-10-21', '10:31'));
      await advisor.runDecisionCycle();
      expect(rows()[1]).toMatchObject({ action: 'HOLD' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('never sells a VWAP rider trade at a level', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:00').getTime() + 20_000));
      const { advisor, setNiftyOpen, setNiftySpot } = await optionsAdvisorScenario({
        analystLevels: levels,
        params: { ...DEFAULT_STRATEGY, rider: { ...DEFAULT_STRATEGY.rider, enabled: true } },
      });
      setNiftyOpen(25_050);
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const [buy] = rows();
      expect(buy?.marketSnapshot.entry?.setup).toBe('vwap-rider');
      expect(buy?.marketSnapshot.entry?.levelTarget).toBeUndefined();
      setNiftySpot(25_070);
      vi.setSystemTime(ist('2026-10-21', '10:01'));
      await advisor.runDecisionCycle();
      expect(rows()[1]).toMatchObject({ action: 'HOLD' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LlmTradeAdvisorService reversal trades of the bot (2026-12-30)', () => {
  // The bot's own entry never finds enough agreeing signals, so only a reversal can be bought.
  const noOwnEntry: StrategyParams = { ...DEFAULT_STRATEGY, minAgreeingScore: 9 };
  const turnedDownHere = niftyTurned({ down: [24_990, 25_010] });
  type ReversalRow = StoredRow & {
    marketSnapshot: {
      blockedBy?: string[];
      entry?: { setup?: string; candidates: Array<{ ask: number }>; reversal?: object };
      position?: { setup?: string; premiumStop?: number | null };
    };
  };

  beforeEach(() => {
    createMany.mockClear();
    findFirst.mockReset().mockResolvedValue(null);
    findMany.mockReset().mockResolvedValue([]);
  });

  /** Starts the loop at `hhmm` with NIFTY at 25,000; `check` runs a later cycle, NIFTY at `spot`. */
  async function startAt(
    hhmm: string,
    options: {
      params?: StrategyParams;
      candles?: ReturnType<typeof niftyTurned>;
      spot?: number;
    } = {},
  ) {
    vi.setSystemTime(ist('2026-10-21', hhmm));
    const scenario = await optionsAdvisorScenario({ params: options.params ?? noOwnEntry });
    scenario.getMinuteCandles.mockImplementation(options.candles ?? turnedDownHere);
    scenario.setNiftySpot(options.spot ?? 25_000);
    await scenario.advisor.startDecisionLoop(['NIFTY']);
    scenario.advisor.stop();
    const check = async (time: string, spot: number) => {
      scenario.setNiftySpot(spot);
      vi.setSystemTime(ist('2026-10-21', time));
      await scenario.advisor.runDecisionCycle();
      return storedRows().at(-1) as ReversalRow | undefined;
    };
    return { ...scenario, check };
  }

  it('buys the put once NIFTY has fallen 50 points from there, with its own 28-point stop', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { check } = await startAt('09:40');
      expect(storedRows()[0]).toMatchObject({ action: 'SKIP' });
      expect(await check('09:45', 24_951)).toMatchObject({ action: 'SKIP' });
      const put = await check('09:50', 24_950);
      expect(put).toMatchObject({
        action: 'BUY',
        marketSnapshot: {
          entry: {
            setup: 'bot',
            reversal: { side: 'PE', from: 25_000, minute: 580, turns: [24_990, 25_010] },
          },
          position: { setup: 'bot' },
        },
      });
      expect(put?.symbol).toMatch(/PE$/);
      const entry = Number(put?.buyPrice);
      const gaps = put!.marketSnapshot.entry!.candidates.map((item) => Math.abs(item.ask - 300));
      expect(Math.abs(entry - 300)).toBe(Math.min(...gaps));
      expect(put?.rationale).toContain('(about 28 NIFTY points away)');
      expect(put?.marketSnapshot.position?.premiumStop).toBeCloseTo(entry - 22, 0);
      expect(put?.rationale).toContain(
        'Why: NIFTY stood at 25,000 at 9:40 AM, near 2 levels where it already turned down this ' +
          'month (24,990 and 25,010), and has fallen at least 50 points since, so we bet on that turn.',
      );
      expect(put?.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
      expect((put?.rationale as string).length).toBeLessThanOrEqual(1_200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not sold because the 15-minute trend still points up, also after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { check } = await startAt('09:40');
      const put = await check('09:50', 24_950);
      expect(put).toMatchObject({ action: 'BUY' });
      // Past the minimum hold of 15 minutes, in an uptrend.
      const held = await check('10:10', 24_950);
      expect(held?.marketSnapshot.readings?.[0]).toMatchObject({ chart: { higherTrend: 'up' } });
      expect(held).toMatchObject({ action: 'HOLD', tuuid: put?.tuuid });
      readStoredRows();
      await startAt('10:15', { spot: 24_950 });
      expect(storedRows().at(-1)).toMatchObject({ action: 'HOLD', tuuid: put?.tuuid });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts from the newest check at such a level, for 2 hours, also after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { check } = await startAt('09:40');
      // Still at both highs, 15 points lower: 24,985 is where it counts from now.
      expect(await check('09:45', 24_985)).toMatchObject({ action: 'SKIP' });
      expect(await check('09:50', 24_940)).toMatchObject({ action: 'SKIP' });
      readStoredRows();
      const next = await startAt('09:55', { spot: 24_940 });
      expect(storedRows().at(-1)).toMatchObject({ action: 'SKIP' });
      expect(await next.check('10:00', 24_935)).toMatchObject({
        action: 'BUY',
        marketSnapshot: { entry: { reversal: { from: 24_985, minute: 585 } } },
      });

      createMany.mockClear();
      findMany.mockReset().mockResolvedValue([]);
      findFirst.mockReset().mockResolvedValue(null);
      const late = await startAt('09:40');
      expect(await late.check('11:45', 24_900)).toMatchObject({ action: 'SKIP' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps to its hours: no buy in the 11:00 break or after 1:25 PM', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const morning = await startAt('10:50');
      expect(await morning.check('11:00', 24_940)).toMatchObject({
        action: 'SKIP',
        marketSnapshot: { blockedBy: expect.arrayContaining(['entry-window']) },
      });
      expect(await morning.check('11:30', 24_940)).toMatchObject({ action: 'BUY' });

      createMany.mockClear();
      const afternoon = await startAt('13:20');
      const asked = afternoon.getMinuteCandles.mock.calls.length;
      expect(await afternoon.check('13:30', 24_940)).toMatchObject({ action: 'SKIP' });
      // Nothing to wait for any more, so NIFTY's candles are not read either.
      expect(afternoon.getMinuteCandles).toHaveBeenCalledTimes(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps to its 10-minute wait after a sale and to 3 trades a day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const trade = (id: string, bought: string, sold: string) => {
        const row = { symbol: BOUGHT, tuuid: id, buyPrice: 300, marketSnapshot: {} };
        return [
          { ...row, action: 'BUY', decidedAt: ist('2026-10-21', bought), sellPrice: null },
          { ...row, action: 'EXIT', decidedAt: ist('2026-10-21', sold), sellPrice: 305 },
        ];
      };
      findMany.mockResolvedValue(trade('one', '09:31', '09:45'));
      const waiting = await startAt('09:46');
      expect(await waiting.check('09:50', 24_940)).toMatchObject({
        action: 'SKIP',
        marketSnapshot: { blockedBy: expect.arrayContaining(['cooldown']) },
      });
      expect(await waiting.check('09:55', 24_940)).toMatchObject({ action: 'BUY' });

      createMany.mockClear();
      findMany.mockResolvedValue([
        ...trade('one', '09:31', '09:32'),
        ...trade('two', '09:33', '09:34'),
        ...trade('three', '09:35', '09:36'),
      ]);
      const done = await startAt('09:46');
      expect(await done.check('09:55', 24_940)).toMatchObject({
        action: 'SKIP',
        marketSnapshot: { blockedBy: expect.arrayContaining(['daily-trade-limit']) },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('buys each turn once: after the sale it waits for NIFTY to stand at such a level again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { check, optionPrice, setOptionPriceFactor } = await startAt('09:40');
      const put = await check('09:45', 24_940);
      expect(put).toMatchObject({ action: 'BUY' });
      const stop = Number(put?.marketSnapshot.position?.premiumStop);
      setOptionPriceFactor((stop - 1) / optionPrice(put?.symbol as string));
      expect(await check('09:50', 24_940)).toMatchObject({ action: 'EXIT', tuuid: put?.tuuid });
      setOptionPriceFactor(1);
      expect(await check('10:05', 24_930)).toMatchObject({ action: 'SKIP' });
      expect(await check('10:10', 25_005)).toMatchObject({ action: 'SKIP' });
      expect(await check('10:15', 24_955)).toMatchObject({
        action: 'BUY',
        marketSnapshot: { entry: { reversal: { from: 25_005 } } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves its own entries as they are: they come first, also at such a level', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await startAt('10:30', { params: { ...DEFAULT_STRATEGY, botTargetPremium: null } });
      const [buy] = storedRows() as ReversalRow[];
      expect(buy).toMatchObject({ action: 'BUY', symbol: BOUGHT });
      expect(buy?.marketSnapshot.entry?.reversal).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for no side where NIFTY turned both ways, and never with botReversals off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const both = await startAt('09:40', {
        candles: niftyTurned({ down: [24_990, 25_010], up: [24_980, 25_020] }),
      });
      expect(await both.check('09:45', 24_940)).toMatchObject({ action: 'SKIP' });
      expect(await both.check('09:50', 25_060)).toMatchObject({ action: 'SKIP' });

      createMany.mockClear();
      const off = await startAt('09:40', { params: { ...noOwnEntry, botReversals: false } });
      expect(await off.check('09:45', 24_940)).toMatchObject({ action: 'SKIP' });
      expect(off.getMinuteCandles).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LlmTradeAdvisorService VWAP rider', () => {
  const riderOn: StrategyParams = {
    ...DEFAULT_STRATEGY,
    rider: { ...DEFAULT_STRATEGY.rider, enabled: true },
  };
  // 2 lots on strong days (off by default for now), to keep that path tested.
  const riderTwoLots: StrategyParams = {
    ...riderOn,
    rider: { ...riderOn.rider, strongDayLots: 2 },
  };
  type RiderRow = StoredRow & {
    marketSnapshot: StoredRow['marketSnapshot'] & {
      entry?: {
        setup?: string;
        chosen: string;
        candidates: Array<{ symbol: string; ask: number }>;
        bigStocksPct?: number;
      };
      position?: {
        setup?: string;
        premiumStop?: number | null;
        profitLockPrice?: number | null;
        wallTarget?: number | null;
        wallStop?: number;
      };
    };
  };
  const rows = () => storedRows() as RiderRow[];

  const BIG_STOCKS = Object.keys(DEFAULT_STRATEGY.rider.bigStocks!.weights);
  /** Kite's 1-minute candles with the `risen` big stocks up from 9:30 to 10:00, the rest down. */
  const stockCandles = (risen: readonly string[]) => async (token: number) => {
    const stock = BIG_STOCKS.find((name) => findKiteInstrument(name)?.instrumentToken === token);
    const candle = (hhmm: string, close: number) => ({
      t: ist('2026-10-21', hhmm).toISOString(),
      o: close,
      h: close,
      l: close,
      c: close,
      v: 100,
    });
    return stock ? [candle('09:29', 100), candle('09:59', risen.includes(stock) ? 101 : 99)] : [];
  };

  beforeEach(() => {
    createMany.mockClear();
    findFirst.mockReset().mockResolvedValue(null);
    findMany.mockReset().mockResolvedValue([]);
  });

  /**
   * Starts the loop at 10:00 with the rider on; its first row is the rider's BUY. By default a
   * normal day: VIX +1% and NIFTY opening 0.2% up (under the 0.5% strong-day gap). Without `risen`
   * the big stocks have no prices, so the rider trades without that check.
   */
  async function riderBuy(
    options: {
      vixPct?: number;
      niftyOpen?: number;
      params?: StrategyParams;
      callWall?: number;
      risen?: readonly string[];
      candles?: (token: number, from: string) => Promise<object[]>;
      siren?: { play: (kind: 'BUY' | 'EXIT') => Promise<number> };
    } = {},
  ) {
    vi.setSystemTime(new Date(ist('2026-10-21', '10:00').getTime() + 20_000));
    const scenario = await optionsAdvisorScenario({
      params: options.params ?? riderOn,
      ...(options.siren ? { siren: options.siren } : {}),
    });
    scenario.setNiftyOpen(options.niftyOpen ?? 25_050);
    if (options.vixPct !== undefined) {
      scenario.setVixPct(options.vixPct);
    }
    if (options.callWall !== undefined) {
      scenario.setCallWall(options.callWall);
    }
    if (options.risen !== undefined) {
      scenario.getMinuteCandles.mockImplementation(stockCandles(options.risen));
    }
    if (options.candles !== undefined) {
      scenario.getMinuteCandles.mockImplementation(options.candles);
    }
    await scenario.advisor.startDecisionLoop(['NIFTY']);
    scenario.advisor.stop();
    const buy = rows()[0];
    const entry = Number(buy?.buyPrice);
    // The option's own price at the buy, so `setBoughtPrice` moves the rider's contract.
    const at = (price: number) =>
      scenario.setOptionPriceFactor((price - 0.1) / scenario.optionPrice(buy?.symbol as string));
    return { ...scenario, buy, entry, at };
  }

  it('buys at 10:00 inside the cooldown after a bot trade was stopped out at 9:52', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const at = (hhmm: string, seconds: number) =>
        new Date(ist('2026-10-21', hhmm).getTime() + seconds * 1_000);
      const botTrade = { symbol: 'NIFTY26OCT25250CE', tuuid: 'bot-trade', buyPrice: 302.75 };
      findMany.mockResolvedValue([
        {
          ...botTrade,
          action: 'BUY',
          decidedAt: at('09:50', 21),
          sellPrice: null,
          marketSnapshot: {},
        },
        {
          ...botTrade,
          action: 'EXIT',
          decidedAt: at('09:52', 6),
          sellPrice: 291.3,
          marketSnapshot: {},
        },
      ]);
      // The bot itself still waits: with the rider off, 10:00 is a SKIP for the cooldown.
      vi.setSystemTime(at('10:00', 20));
      const bot = await optionsAdvisorScenario();
      bot.setNiftyOpen(25_050);
      await bot.advisor.startDecisionLoop(['NIFTY']);
      bot.advisor.stop();
      expect(rows()[0]).toMatchObject({
        action: 'SKIP',
        marketSnapshot: { blockedBy: expect.arrayContaining(['cooldown']) },
      });
      // The rider does not wait for it.
      createMany.mockClear();
      const { buy } = await riderBuy();
      expect(buy).toMatchObject({
        action: 'BUY',
        marketSnapshot: { entry: { setup: 'vwap-rider' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is off by default: the 10:00 cycle does not buy as the rider', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:00').getTime() + 20_000));
      const { advisor } = await optionsAdvisorScenario();
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      expect(rows()[0]?.marketSnapshot.entry?.setup).not.toBe('vwap-rider');
    } finally {
      vi.useRealTimers();
    }
  });

  it('buys a call at 10:00 with the future above VWAP: the ask nearest ₹300, a fixed 18% stop', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { buy, entry, completeJson } = await riderBuy();
      expect(buy).toMatchObject({ action: 'BUY' });
      expect(buy?.symbol).toMatch(/CE$/);
      expect(buy?.tuuid).toMatch(UUID);
      const snapshot = buy!.marketSnapshot;
      expect(snapshot.entry).toMatchObject({
        setup: 'vwap-rider',
        chosen: buy?.symbol,
        riderStrongDay: false,
      });
      const target = DEFAULT_STRATEGY.rider.targetPremium;
      expect(target).toBe(300);
      const gaps = snapshot.entry!.candidates.map((item) => Math.abs(item.ask - target));
      expect(Math.abs(entry - target)).toBe(Math.min(...gaps));
      expect(buy?.rationale).toContain('the option priced nearest ₹300.00');
      // No chart plan or ₹ profit lock: a fixed stop 18% under the buy, on the tick.
      expect(snapshot.entry?.plan).toBeUndefined();
      expect(snapshot.position).toMatchObject({
        setup: 'vwap-rider',
        stopSpot: null,
        profitLockPrice: null,
      });
      expect(snapshot.position?.premiumStop).toBeCloseTo(
        Math.floor((entry * 0.82) / 0.05 + 1e-9) * 0.05,
        2,
      );
      expect(buy?.rationale).toContain("to ride the day's move");
      expect(buy?.rationale).toContain(
        'Once it is ₹50 above the buy price, the stop-loss order moves up to keep 60% of its best gain',
      );
      expect(buy?.rationale).toContain(
        'For the first 15 minutes (until 10:15 AM) only that stop-loss can sell it.',
      );
      expect(buy?.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
      expect(completeJson).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('buys when enough of the biggest stocks move its way, and stores how much of them did', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // All but HDFC Bank rose: 79.7% of the ten by index weight.
      const { buy, getMinuteCandles } = await riderBuy({
        risen: BIG_STOCKS.filter((stock) => stock !== 'HDFCBANK'),
      });
      expect(buy).toMatchObject({
        action: 'BUY',
        marketSnapshot: { entry: { setup: 'vwap-rider', bigStocksPct: 79.7 } },
      });
      expect(buy?.rationale).toContain(
        "79% of NIFTY's biggest stocks (by weight) had risen since 9:30 AM.",
      );
      expect(buy?.rationale).toContain('Once it is ₹50 above the buy price');
      // One request for NIFTY's candles of the month, then one for each stock.
      expect(getMinuteCandles).toHaveBeenCalledTimes(1 + BIG_STOCKS.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not buy when the biggest stocks move the other way; the bot decides by itself', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Only Kotak Bank and M&M rose: 10.4% of the ten by index weight.
      const { buy, logger } = await riderBuy({ risen: ['KOTAKBANK', 'M&M'] });
      expect(logger.info).toHaveBeenCalledWith(
        { reason: 'big-stocks-against', index: 'NIFTY', side: 'CE', bigStocksPct: 10.4 },
        'VWAP rider: no trade.',
      );
      // The bot's own rules were ready to buy at 10:00, so it did.
      expect(buy).toMatchObject({ action: 'BUY', marketSnapshot: { entry: { setup: 'bot' } } });
      expect(buy?.marketSnapshot.entry?.bigStocksPct).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('says in the 10:00 SKIP why the rider did not buy, when the bot does not buy either', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A bot trade stopped out at 9:52 keeps the bot in its cooldown at 10:00.
      const botTrade = { symbol: 'NIFTY26OCT25250CE', tuuid: 'bot-trade', buyPrice: 302.75 };
      findMany.mockResolvedValue([
        { ...botTrade, action: 'BUY', decidedAt: ist('2026-10-21', '09:50'), marketSnapshot: {} },
        {
          ...botTrade,
          action: 'EXIT',
          decidedAt: ist('2026-10-21', '09:52'),
          sellPrice: 291.3,
          marketSnapshot: {},
        },
      ]);
      const { buy: skip } = await riderBuy({ risen: ['KOTAKBANK', 'M&M'] });
      expect(skip).toMatchObject({
        action: 'SKIP',
        marketSnapshot: { blockedBy: expect.arrayContaining(['cooldown']) },
      });
      expect(skip?.rationale).toContain(
        "The rider did not buy a call: only 10% of NIFTY's biggest stocks (by weight) had risen " +
          'since 9:30 AM, and it needs at least 20%.',
      );
      expect(skip?.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it('buys without the check when the stock prices cannot be read, or with the rule off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // No stock has prices: it stops asking after 3, says so in the log, and buys as before.
      const unread = await riderBuy();
      expect(unread.buy).toMatchObject({
        action: 'BUY',
        marketSnapshot: { entry: { setup: 'vwap-rider' } },
      });
      expect(unread.buy?.marketSnapshot.entry?.bigStocksPct).toBeUndefined();
      expect(unread.buy?.rationale).not.toContain('biggest stocks');
      expect(unread.getMinuteCandles).toHaveBeenCalledTimes(1 + 3);
      expect(unread.logger.warn).toHaveBeenCalledWith(
        { read: 0, needed: 8 },
        'VWAP rider: too few of the biggest stocks could be read; trading without that check.',
      );

      // Off: every big stock fell, and the rider still buys its call without asking for them.
      createMany.mockClear();
      const off = await riderBuy({
        risen: [],
        params: { ...riderOn, rider: { ...riderOn.rider, bigStocks: null } },
      });
      expect(off.buy).toMatchObject({
        action: 'BUY',
        marketSnapshot: { entry: { setup: 'vwap-rider' } },
      });
      expect(off.getMinuteCandles.mock.calls.map(([token]) => token)).toEqual([NIFTY_TOKEN]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rides through dips the profit lock would sell, then sells at a half-hour mark under VWAP', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at, setFuturesOverVwap } = await riderBuy();
      // +₹40 (short of the rider's ₹50 lock), then back to −10%: the bot's ratchet would have sold
      // near its buy price.
      at(entry + 40);
      vi.setSystemTime(ist('2026-10-21', '10:05'));
      await advisor.runDecisionCycle();
      at(entry * 0.9);
      vi.setSystemTime(ist('2026-10-21', '10:10'));
      await advisor.runDecisionCycle();
      // Under VWAP between checks: still held.
      setFuturesOverVwap(-5);
      vi.setSystemTime(ist('2026-10-21', '10:35'));
      await advisor.runDecisionCycle();
      // The 11:00 mark under VWAP: sold, same tuuid.
      vi.setSystemTime(ist('2026-10-21', '11:00'));
      await advisor.runDecisionCycle();

      const after = rows().slice(1);
      expect(after.map((row) => row.action)).toEqual(['HOLD', 'HOLD', 'HOLD', 'EXIT']);
      for (const row of after) {
        expect(row).toMatchObject({ symbol: buy?.symbol, tuuid: buy?.tuuid });
        expect(row.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
      }
      expect(after[1]?.marketSnapshot.position).toMatchObject({
        setup: 'vwap-rider',
        profitLockPrice: null,
        premiumStop: buy?.marketSnapshot.position?.premiumStop,
      });
      expect(after[3]?.marketSnapshot.exit?.reason).toBe('vwap-cross');
      expect(after[3]?.rationale).toContain("the day's average traded price");
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells at 10:15 when the future has fallen under VWAP soon after the buy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, setFuturesOverVwap } = await riderBuy();
      expect(buy?.rationale).toContain(
        "futures close below the day's average price on the hour and half-hour (also at 10:15 AM, 10:20 AM and 10:25 AM)",
      );
      // Under VWAP at 10:10, inside the 15-minute hold: still held.
      setFuturesOverVwap(-5);
      vi.setSystemTime(ist('2026-10-21', '10:10'));
      await advisor.runDecisionCycle();
      vi.setSystemTime(ist('2026-10-21', '10:15'));
      await advisor.runDecisionCycle();

      const after = rows().slice(1);
      expect(after.map((row) => row.action)).toEqual(['HOLD', 'EXIT']);
      expect(after[1]).toMatchObject({ symbol: buy?.symbol, tuuid: buy?.tuuid });
      expect(after[1]?.marketSnapshot.exit?.reason).toBe('vwap-cross');
      expect(after[1]?.rationale).toContain('also at 10:15 AM, 10:20 AM and 10:25 AM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells on its 18% stop as a stop-loss, not a profit lock, after a big gain', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at } = await riderBuy();
      // +₹40: short of the ₹50 that starts the rider's profit lock (after the 15-minute hold).
      at(entry + 40);
      vi.setSystemTime(ist('2026-10-21', '10:20'));
      await advisor.runDecisionCycle();
      // Just under the stop, within the stop-loss order's ₹5 limit (a gap further down would wait
      // unfilled to be re-priced, as for the bot's own trades).
      at(entry * 0.81);
      vi.setSystemTime(ist('2026-10-21', '10:25'));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'stop-loss' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps 60% of the best gain once a rider trade is ₹50 up, and sells there as a profit lock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at } = await riderBuy();
      at(entry + 60);
      vi.setSystemTime(ist('2026-10-21', '10:20'));
      await advisor.runDecisionCycle();
      const hold = rows().at(-1);
      expect(hold?.action).toBe('HOLD');
      const best = Number(hold?.currentPrice) - entry;
      const lock = entry + best * 0.6;
      expect(hold?.marketSnapshot.position?.profitLockPrice).toBeCloseTo(lock, 2);
      expect(hold?.rationale).toContain('the profit lock, keeping 60% of its best gain');
      // Back to ₹2 under the lock (within the stop-loss order's ₹5 limit): sold as a profit lock.
      at(lock - 2);
      vi.setSystemTime(ist('2026-10-21', '10:25'));
      await advisor.runDecisionCycle();
      const exit = rows().at(-1);
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'profit-lock' } },
      });
      expect(Number(exit?.sellPrice)).toBeGreaterThan(entry);
      expect(exit?.rationale).toContain('slipped back to its profit lock');
      expect(exit?.rationale).toContain('keeps 60% of its best gain');
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds a rider trade 15% down in its first 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at } = await riderBuy();
      at(entry * 0.85);
      vi.setSystemTime(ist('2026-10-21', '10:05'));
      await advisor.runDecisionCycle();
      const hold = rows().at(-1);
      expect(hold).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
      expect(hold?.rationale).toContain('until 10:15 AM only the stop-loss order at');
      at(entry + 10);
      vi.setSystemTime(ist('2026-10-21', '10:20'));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)?.action).toBe('HOLD');
      expect(rows().at(-1)?.rationale).not.toContain('until 10:15 AM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells a rider trade 18% down in its first 15 minutes, as a stop-loss', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, at } = await riderBuy();
      const stop = buy?.marketSnapshot.position?.premiumStop as number;
      at(stop - 2);
      vi.setSystemTime(ist('2026-10-21', '10:05'));
      await advisor.runDecisionCycle();
      const exit = rows().at(-1);
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'stop-loss' } },
      });
      expect(exit?.rationale).toContain('the option traded at our planned loss limit of');
    } finally {
      vi.useRealTimers();
    }
  });

  it('on a strong day (VIX up 3%) does not sell the rider trade on the VWAP check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, setFuturesOverVwap } = await riderBuy({ vixPct: 3 });
      expect(buy).toMatchObject({ action: 'BUY' });
      expect(buy?.marketSnapshot.entry).toMatchObject({ riderStrongDay: true });
      expect(buy?.marketSnapshot.position).toMatchObject({ riderStrongDay: true });
      expect(buy?.rationale).toContain('Strong day: the fear index (India VIX) is up 3.0%');
      // 1 lot for now, even on a strong day (rider.strongDayLots).
      expect(buy?.rationale).toContain('Bought 1 lot (65 units)');
      expect(buy?.rationale).not.toContain('is bought with');
      expect(buy?.marketSnapshot.entry).toMatchObject({ lots: 1 });
      expect(buy?.marketSnapshot.position).toMatchObject({ lotSize: 65 });
      expect(buy?.rationale).not.toContain("futures close below the day's average price");
      // The 10:30 mark with futures under VWAP: a normal rider trade is sold here, this one is held.
      setFuturesOverVwap(-5);
      vi.setSystemTime(ist('2026-10-21', '10:30'));
      await advisor.runDecisionCycle();
      const hold = rows().at(-1);
      expect(hold).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
      expect(hold?.rationale).toContain('which does not sell it on a strong day');
      expect(hold?.rationale).toContain("on this strong day it is not sold on the day's average price checks");
      vi.setSystemTime(ist('2026-10-21', '15:10'));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'square-off' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('with strongDayLots 2, a 0.6% gap day buys 2 lots and counts P&L and charges on 130 units', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy } = await riderBuy({ niftyOpen: 25_150, params: riderTwoLots });
      expect(buy).toMatchObject({ action: 'BUY' });
      expect(buy?.marketSnapshot.entry).toMatchObject({ riderStrongDay: true, lots: 2 });
      expect(buy?.marketSnapshot.position).toMatchObject({ lotSize: 130, riderStrongDay: true });
      expect(buy?.marketSnapshot.fees).toMatchObject({ lotSize: 130 });
      expect(buy?.rationale).toContain('Bought 2 lots (130 units)');
      expect(buy?.rationale).toContain("Strong day: NIFTY opened 0.6% above yesterday's close");
      expect(buy?.rationale).toContain('is bought with 2 lots');
      vi.setSystemTime(ist('2026-10-21', '15:10'));
      await advisor.runDecisionCycle();
      const exit = rows().at(-1);
      expect(exit).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'square-off' }, fees: { lotSize: 130 } },
      });
      expect(exit?.rationale).toContain('after estimated charges on 2 lots');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells a rider trade by 15:10, before the bot’s 15:15 square-off', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor } = await riderBuy();
      vi.setSystemTime(ist('2026-10-21', '15:10'));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'square-off' } },
      });
      expect(rows().at(-1)?.rationale).toContain('3:10 PM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not sell on a low from before the profit lock was raised (18 Dec 2026)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at, getMinuteCandles } = await riderBuy();
      const candle = (hhmm: string, low: number) => ({
        t: ist('2026-10-21', hhmm).toISOString(),
        o: entry + 60,
        h: entry + 62,
        l: low,
        c: entry + 60,
        v: 1_000,
      });
      // The 10:40 candle traded at +₹20, then ran up to +₹60 before the review 21 s into it.
      getMinuteCandles.mockResolvedValue([candle('10:40', entry + 20)]);
      at(entry + 60);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:40').getTime() + 21_000));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({ action: 'HOLD' });
      // The review raised the lock to about +₹36.
      const lock = rows().at(-1)!.marketSnapshot.position!.profitLockPrice!;
      expect(lock).toBeGreaterThan(entry + 35);

      // Seconds later the same candle still shows its +₹20 low: that was before the raise.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:40').getTime() + 40_000));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({ action: 'HOLD' });

      // A later candle that trades under the lock does sell it.
      getMinuteCandles.mockResolvedValue([candle('10:40', entry + 20), candle('10:41', lock - 1)]);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:41').getTime() + 40_000));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'profit-lock' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sells at the raised lock at once when the option itself is under it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at } = await riderBuy();
      at(entry + 60);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:40').getTime() + 21_000));
      await advisor.runDecisionCycle();
      const lock = rows().at(-1)!.marketSnapshot.position!.profitLockPrice!;
      at(lock - 1);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:40').getTime() + 36_000));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'profit-lock' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('after a restart, does not sell a locked trade on lows from before the lock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at } = await riderBuy();
      at(entry + 60);
      vi.setSystemTime(new Date(ist('2026-10-21', '10:40').getTime() + 21_000));
      await advisor.runDecisionCycle();
      const hold = rows().at(-1);
      expect(hold?.action).toBe('HOLD');
      const lock = hold!.marketSnapshot.position!.profitLockPrice!;
      // Restarts the bot with these 1-minute candles; returns the rows it stores.
      const restart = async (candles: object[]) => {
        const before = rows().length;
        findFirst
          .mockResolvedValueOnce({
            symbol: buy?.symbol,
            action: 'HOLD',
            instrumentToken: buy?.instrumentToken,
            marketSnapshot: hold?.marketSnapshot,
            decidedAt: new Date(ist('2026-10-21', '10:40').getTime() + 21_000),
            currentPrice: Number(hold?.currentPrice),
            tuuid: buy?.tuuid,
          })
          .mockResolvedValueOnce({
            asOf: new Date(ist('2026-10-21', '10:00').getTime() + 20_000),
            decidedAt: new Date(ist('2026-10-21', '10:00').getTime() + 20_000),
            buyPrice: entry,
            instrumentToken: buy?.instrumentToken,
            marketSnapshot: buy?.marketSnapshot,
            tuuid: buy?.tuuid,
          });
        const next = await optionsAdvisorScenario({ params: riderOn });
        next.setOptionPriceFactor((entry + 59.9) / next.optionPrice(buy?.symbol as string));
        next.getMinuteCandles.mockResolvedValue(candles);
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        return rows().slice(before);
      };
      const candle = (hhmm: string, low: number) => ({
        t: ist('2026-10-21', hhmm).toISOString(),
        o: low + 2,
        h: low + 3,
        l: low,
        c: low + 2,
        v: 1_000,
      });
      // 10:20 traded near the buy price, long before the lock; it must not sell the trade now.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:46').getTime() + 20_000));
      expect(
        await restart([candle('10:20', entry + 1), candle('10:45', entry + 55)]),
      ).toMatchObject([
        {
          action: 'HOLD',
          tuuid: buy?.tuuid,
          marketSnapshot: { position: { profitLockPrice: lock } },
        },
      ]);
      // A dip under the lock while the bot was stopped still sells it.
      expect(await restart([candle('10:20', entry + 1), candle('10:44', lock - 1)])).toMatchObject([
        {
          action: 'EXIT',
          tuuid: buy?.tuuid,
          marketSnapshot: { exit: { reason: 'profit-lock' } },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // One 5-minute review at `hhmm`; returns the row it stored.
  const reviewAt = async (advisor: { runDecisionCycle: () => Promise<unknown> }, hhmm: string) => {
    vi.setSystemTime(ist('2026-10-21', hhmm));
    await advisor.runDecisionCycle();
    return rows().at(-1);
  };

  // The test market's call wall is 25,250, so a call is at it from 25,212 up (0.15% short of it).
  it('moves the stop-loss up at the option wall, and sells there if the option falls back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at, setNiftySpot } = await riderBuy();
      expect(buy?.marketSnapshot.entry?.wallTarget).toBe(25_250);
      expect(buy?.rationale?.length).toBeLessThanOrEqual(1_200);
      expect(
        buy?.rationale?.endsWith(
          "Also, if NIFTY rises to 25,212, near the option wall at 25,250 (the call strike with the most open interest), the stop-loss moves up to ₹20 under the option's price, so the trade goes on if the wall breaks. The wall is checked again every 5 minutes, and this level moves with it.",
        ),
      ).toBe(true);

      // Just short of the wall: the stop-loss stays 18% under the buy price.
      at(entry + 30);
      setNiftySpot(25_210);
      const before = await reviewAt(advisor, '10:20');
      expect(before?.action).toBe('HOLD');
      expect(before?.marketSnapshot.position?.wallStop).toBeUndefined();
      expect(before?.rationale).toContain(
        "; if NIFTY rises to 25,212, near the option wall at 25,250 (the call strike with the most open interest), the stop-loss moves up to ₹20 under the option's price.",
      );

      // At the wall: not sold; the stop-loss is now ₹20 under the option's price.
      setNiftySpot(25_213);
      const atWall = await reviewAt(advisor, '10:25');
      expect(atWall).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
      const stop = Number(atWall?.currentPrice) - 20;
      expect(atWall?.marketSnapshot.position?.wallStop).toBeCloseTo(stop, 2);
      expect(atWall?.rationale).toContain(
        `the stop-loss order sells at ₹${stop.toFixed(2)} (moved up at the option wall; it moves up to keep 60% of its best gain once the option reaches`,
      );
      expect(atWall?.rationale).toContain(
        'NIFTY has reached the option wall at 25,250 (the call strike with the most open interest): if the wall breaks, the trade goes on, and if it holds, the stop-loss sells it.',
      );

      // The wall holds and the option falls back to that stop: sold there.
      setNiftySpot(25_180);
      at(stop - 1);
      const exit = await reviewAt(advisor, '10:35');
      expect(exit).toMatchObject({
        action: 'EXIT',
        tuuid: buy?.tuuid,
        marketSnapshot: { exit: { reason: 'option-wall', priceSource: 'stop-order' } },
      });
      expect(Number(exit?.sellPrice)).toBeGreaterThan(entry);
      expect(exit?.rationale).toContain(
        `NIFTY had reached the option wall (the call strike with the most open interest), where rises often stall, so the stop-loss had moved up to ₹${stop.toFixed(2)}; the option then slipped back to it.`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes on when the wall breaks: the stop-loss follows the price up, never down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at, setNiftySpot } = await riderBuy();
      at(entry + 30);
      setNiftySpot(25_213);
      const first = (await reviewAt(advisor, '10:20'))?.marketSnapshot.position?.wallStop as number;
      expect(first).toBeCloseTo(entry + 10, 0);
      // Past the wall with a higher option price: the stop-loss moves up with it.
      at(entry + 45);
      setNiftySpot(25_270);
      const second = await reviewAt(advisor, '10:25');
      expect(second?.action).toBe('HOLD');
      expect(second?.marketSnapshot.position?.wallStop).toBeCloseTo(first + 15, 0);
      // A small dip, still past the wall: it stays where it is.
      at(entry + 40);
      const third = await reviewAt(advisor, '10:35');
      expect(third?.action).toBe('HOLD');
      expect(third?.marketSnapshot.position?.wallStop).toBe(
        second?.marketSnapshot.position?.wallStop,
      );
      // ₹100 up the profit lock keeps ₹60. The stop from the wall, ₹80 up, is higher and counts.
      at(entry + 100);
      setNiftySpot(25_350);
      const high = await reviewAt(advisor, '10:40');
      expect(high?.marketSnapshot.position?.profitLockPrice).toBeCloseTo(entry + 60, 0);
      expect(high?.marketSnapshot.position?.wallStop).toBeCloseTo(entry + 80, 0);
      expect(high?.rationale).toContain('(moved up at the option wall);');
      // It still sells on the average-price check and by 15:10, like every rider trade.
      expect(await reviewAt(advisor, '15:10')).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'square-off' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not sell on a low from before the stop-loss moved up at the wall', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at, setNiftySpot, getMinuteCandles } = await riderBuy();
      const candle = (hhmm: string, low: number) => ({
        t: ist('2026-10-21', hhmm).toISOString(),
        o: low + 2,
        h: low + 3,
        l: low,
        c: low + 2,
        v: 1_000,
      });
      const reviewLate = async (hhmm: string, seconds: number) => {
        vi.setSystemTime(new Date(ist('2026-10-21', hhmm).getTime() + seconds * 1_000));
        await advisor.runDecisionCycle();
        return rows().at(-1);
      };
      // The 10:40 candle traded at the buy price, then ran up to +₹30 before the review.
      getMinuteCandles.mockResolvedValue([candle('10:40', entry)]);
      at(entry + 30);
      setNiftySpot(25_213);
      const raised = await reviewLate('10:40', 21);
      expect(raised?.marketSnapshot.position?.wallStop).toBeCloseTo(entry + 10, 0);
      // Seconds later the same candle still shows that low: it was before the stop-loss moved up.
      expect((await reviewLate('10:40', 40))?.action).toBe('HOLD');
      // A later candle that trades under it does sell.
      const stop = raised?.marketSnapshot.position?.wallStop as number;
      getMinuteCandles.mockResolvedValue([candle('10:40', entry), candle('10:41', stop - 1)]);
      expect(await reviewLate('10:41', 40)).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'option-wall' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the new wall when the option wall moves up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at, setNiftySpot, setCallWall } = await riderBuy({
        callWall: 25_150,
      });
      expect(buy?.marketSnapshot.entry?.wallTarget).toBe(25_150);
      at(entry + 30);
      // The wall has moved up by the next review: NIFTY at the old wall no longer counts.
      setCallWall(25_250);
      setNiftySpot(25_150);
      const moved = await reviewAt(advisor, '10:20');
      expect(moved?.action).toBe('HOLD');
      expect(moved?.marketSnapshot.position?.wallTarget).toBe(25_250);
      expect(moved?.marketSnapshot.position?.wallStop).toBeUndefined();
      expect(moved?.rationale).toContain(
        'near the option wall at 25,250 (the call strike with the most open interest; it was at 25,150 at the last check)',
      );
      // Unchanged at the review after: the text no longer names the old wall.
      expect((await reviewAt(advisor, '10:25'))?.rationale).not.toContain('at the last check');
      setNiftySpot(25_213);
      const atWall = await reviewAt(advisor, '10:30');
      expect(atWall).toMatchObject({
        action: 'HOLD',
        tuuid: buy?.tuuid,
        marketSnapshot: { position: { wallTarget: 25_250 } },
      });
      expect(atWall?.marketSnapshot.position?.wallStop).toBeCloseTo(entry + 10, 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves the stop-loss at once when the option wall has come down to where NIFTY is', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at, setNiftySpot, setCallWall } = await riderBuy();
      expect(buy?.marketSnapshot.entry?.wallTarget).toBe(25_250);
      at(entry + 30);
      setNiftySpot(25_120);
      const before = await reviewAt(advisor, '10:20');
      expect(before?.marketSnapshot.position?.wallStop).toBeUndefined();
      setCallWall(25_150);
      const atWall = await reviewAt(advisor, '10:25');
      expect(atWall?.action).toBe('HOLD');
      expect(atWall?.marketSnapshot.position?.wallStop).toBeCloseTo(entry + 10, 0);
      expect(atWall?.rationale).toContain('NIFTY has reached the option wall at 25,150');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the last option wall while the open interest of a strike is missing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at, setNiftySpot, setMissingOi } = await riderBuy();
      at(entry + 30);
      setNiftySpot(25_100);
      // Without the biggest strike's quote, the strike next to NIFTY would look like the wall.
      setMissingOi('NIFTY26OCT25250CE');
      const hold = await reviewAt(advisor, '10:20');
      expect(hold?.action).toBe('HOLD');
      expect(hold?.marketSnapshot.position?.wallTarget).toBe(25_250);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a wall that appears later when none lay ahead at the buy', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // NIFTY is at 25,000 at the buy, so a wall there has already been reached.
      const { advisor, buy, entry, at, setNiftySpot, setCallWall } = await riderBuy({
        callWall: 25_000,
      });
      expect(buy?.marketSnapshot.entry?.wallTarget).toBeUndefined();
      expect(buy?.marketSnapshot.position?.wallTarget).toBeNull();
      expect(buy?.rationale).toContain(
        'No option wall lies ahead now; it is checked again every 5 minutes',
      );
      at(entry + 30);
      const none = await reviewAt(advisor, '10:20');
      expect(none?.action).toBe('HOLD');
      expect(none?.marketSnapshot.position?.wallTarget).toBeNull();
      setCallWall(25_200);
      expect((await reviewAt(advisor, '10:25'))?.marketSnapshot.position?.wallTarget).toBe(25_200);
      setNiftySpot(25_163);
      const atWall = await reviewAt(advisor, '10:30');
      expect(atWall?.action).toBe('HOLD');
      expect(atWall?.marketSnapshot.position?.wallStop).toBeCloseTo(entry + 10, 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves the stop-loss up at the wall inside the first 15 minutes too, and can sell there', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, entry, at, setNiftySpot } = await riderBuy();
      at(entry + 5);
      setNiftySpot(25_213);
      const hold = await reviewAt(advisor, '10:05');
      expect(hold?.action).toBe('HOLD');
      const stop = hold?.marketSnapshot.position?.wallStop as number;
      expect(stop).toBeCloseTo(entry - 15, 0);
      expect(hold?.rationale).toContain(
        `until 10:15 AM only the stop-loss order at ₹${stop.toFixed(2)} can sell it`,
      );
      at(stop - 1);
      expect(await reviewAt(advisor, '10:10')).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { exit: { reason: 'option-wall' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('looks for the wall at the 5-minute reviews only; the moved stop-loss sells within 15 seconds', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((resolve) => setImmediate(resolve));
    };
    let stop: (() => unknown) | undefined;
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:00').getTime() + 20_000));
      const { advisor, setNiftyOpen, setNiftySpot, setOptionPriceFactor, optionPrice } =
        await optionsAdvisorScenario({ params: riderOn });
      stop = () => advisor.stop();
      setNiftyOpen(25_050);
      await advisor.startDecisionLoop(['NIFTY']);
      const [buy] = rows();
      const entry = Number(buy?.buyPrice);
      const at = (price: number) =>
        setOptionPriceFactor((price - 0.1) / optionPrice(buy?.symbol as string));
      // ₹30 under the buy price with NIFTY at the wall: nothing happens before the next review.
      setNiftySpot(25_213);
      await advance(30_000);
      at(entry - 30);
      await advance(30_000);
      at(entry);
      await advance(60_000);
      expect(rows().map((row) => row.action)).toEqual(['BUY']);
      await advance(3 * 60_000);
      expect(rows().map((row) => row.action)).toEqual(['BUY', 'HOLD']);
      expect(rows()[1]?.marketSnapshot.position?.wallStop).toBeCloseTo(entry - 20, 0);
      // The review moved the stop-loss; now the same dip sells at the next 15-second check.
      at(entry - 22);
      await advance(15_000);
      expect(rows()[2]).toMatchObject({
        action: 'EXIT',
        marketSnapshot: { trigger: 'monitor', exit: { reason: 'option-wall' } },
      });
    } finally {
      stop?.();
      vi.useRealTimers();
    }
  });

  it('after a restart, starts from the option wall of the last review', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at, setNiftySpot, setCallWall } = await riderBuy({
        callWall: 25_150,
      });
      at(entry + 5);
      setCallWall(25_250);
      setNiftySpot(25_100);
      const hold = await reviewAt(advisor, '10:20');
      expect(hold?.marketSnapshot.position?.wallTarget).toBe(25_250);
      const stored = {
        buyPrice: entry,
        currentPrice: entry + 5,
        symbol: buy?.symbol,
        instrumentToken: buy?.instrumentToken,
        tuuid: buy?.tuuid,
      };
      const at1000 = ist('2026-10-21', '10:00');
      findFirst
        .mockResolvedValueOnce({
          ...stored,
          action: 'HOLD',
          marketSnapshot: hold?.marketSnapshot,
          decidedAt: ist('2026-10-21', '10:20'),
        })
        .mockResolvedValueOnce({
          ...stored,
          action: 'BUY',
          marketSnapshot: buy?.marketSnapshot,
          asOf: at1000,
          decidedAt: at1000,
        });
      vi.setSystemTime(new Date(ist('2026-10-21', '10:25').getTime() + 20_000));
      const second = await optionsAdvisorScenario({ params: riderOn });
      // The wall cannot be read at the first review, so the last one (25,250) still counts.
      second.setMissingOi('NIFTY26OCT25200CE');
      second.setNiftySpot(25_213);
      await second.advisor.startDecisionLoop(['NIFTY']);
      second.advisor.stop();
      const atWall = rows().at(-1);
      expect(atWall).toMatchObject({
        action: 'HOLD',
        tuuid: buy?.tuuid,
        marketSnapshot: { position: { wallTarget: 25_250 } },
      });
      expect(atWall?.marketSnapshot.position?.wallStop).toBeCloseTo(
        Number(atWall?.currentPrice) - 20,
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('after a restart, keeps the stop-loss from the wall and ignores lows from before it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, entry, at, setNiftySpot } = await riderBuy();
      at(entry + 30);
      setNiftySpot(25_213);
      const hold = await reviewAt(advisor, '10:40');
      const stop = hold?.marketSnapshot.position?.wallStop as number;
      expect(stop).toBeCloseTo(entry + 10, 0);
      const candle = (hhmm: string, low: number) => ({
        t: ist('2026-10-21', hhmm).toISOString(),
        o: low + 2,
        h: low + 3,
        l: low,
        c: low + 2,
        v: 1_000,
      });
      // Restarts the bot at 10:46 with NIFTY back from the wall; returns the last row it stores.
      const restart = async (candles: object[]) => {
        const stored = {
          symbol: buy?.symbol,
          instrumentToken: buy?.instrumentToken,
          tuuid: buy?.tuuid,
          buyPrice: entry,
        };
        const at1000 = ist('2026-10-21', '10:00');
        findFirst
          .mockResolvedValueOnce({
            ...stored,
            action: 'HOLD',
            marketSnapshot: hold?.marketSnapshot,
            decidedAt: ist('2026-10-21', '10:40'),
            currentPrice: Number(hold?.currentPrice),
          })
          .mockResolvedValueOnce({
            ...stored,
            action: 'BUY',
            marketSnapshot: buy?.marketSnapshot,
            asOf: at1000,
            decidedAt: at1000,
          });
        vi.setSystemTime(new Date(ist('2026-10-21', '10:46').getTime() + 20_000));
        const next = await optionsAdvisorScenario({ params: riderOn });
        next.setNiftySpot(25_180);
        next.setOptionPriceFactor((entry + 24.9) / next.optionPrice(buy?.symbol as string));
        next.getMinuteCandles.mockResolvedValue(candles);
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        return rows().at(-1);
      };
      // 10:20 traded at the buy price, before the stop-loss moved up: that does not sell it now.
      expect(await restart([candle('10:20', entry), candle('10:45', entry + 20)])).toMatchObject({
        action: 'HOLD',
        tuuid: buy?.tuuid,
        marketSnapshot: { position: { wallStop: stop } },
      });
      // A dip under it while the bot was stopped does.
      expect(await restart([candle('10:20', entry), candle('10:44', stop - 1)])).toMatchObject({
        action: 'EXIT',
        tuuid: buy?.tuuid,
        marketSnapshot: { exit: { reason: 'option-wall' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is off with wallExit null: no wall noted, and the stop-loss does not move', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, buy, setNiftySpot } = await riderBuy({
        params: { ...riderOn, rider: { ...riderOn.rider, wallExit: null } },
      });
      expect(buy?.marketSnapshot.entry?.setup).toBe('vwap-rider');
      expect(buy?.marketSnapshot.entry?.wallTarget).toBeUndefined();
      expect(buy?.rationale).not.toContain('option wall');
      setNiftySpot(25_213);
      vi.setSystemTime(ist('2026-10-21', '10:20'));
      await advisor.runDecisionCycle();
      expect(rows().at(-1)?.action).toBe('HOLD');
      expect(rows().at(-1)?.rationale).not.toContain('option wall');
      expect(rows().at(-1)?.marketSnapshot.position?.wallStop).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never moves the stop-loss of a bot trade at the option wall', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const { advisor, setNiftySpot } = await optionsAdvisorScenario({ params: riderOn });
      await advisor.startDecisionLoop(['NIFTY']);
      advisor.stop();
      const [buy] = rows();
      expect(buy?.marketSnapshot.entry?.setup).toBe('bot');
      expect(buy?.marketSnapshot.entry?.wallTarget).toBeUndefined();
      setNiftySpot(25_213);
      vi.setSystemTime(ist('2026-10-21', '10:35'));
      await advisor.runDecisionCycle();
      expect(rows()[1]).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
      expect(rows()[1]?.marketSnapshot.position?.wallStop).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs for the terminal: the option, price, stop-loss, raised stop-loss and profit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { advisor, logger, buy, entry, at } = await riderBuy();
      // The last decision; other info lines have nothing for the terminal.
      const terminal = () =>
        logger.info.mock.calls.flatMap(([details]) => details?.terminal ?? []).at(-1);
      const stopLoss = buy?.marketSnapshot.position?.premiumStop as number;
      const option = 'NIFTY 27 OCT 24800 CE';
      const none = { updatedStopLoss: null, profitInr: null, replay: false };
      const trader = 'Rider';
      expect(terminal()).toEqual({
        action: 'BUY',
        trader,
        option,
        price: entry,
        stopLoss,
        ...none,
      });

      at(entry + 60);
      vi.setSystemTime(ist('2026-10-21', '10:20'));
      await advisor.runDecisionCycle();
      const held = rows()[1];
      const raised = held?.marketSnapshot.position?.profitLockPrice as number;
      expect(raised).toBeGreaterThan(entry);
      expect(terminal()).toMatchObject({ action: 'HOLD', option, stopLoss, updatedStopLoss: raised });
      expect(terminal().price).toBeCloseTo(entry + 60, 0);
      expect(terminal().profitInr).toBe(held?.marketSnapshot.position?.netPnlInr);

      vi.setSystemTime(ist('2026-10-21', '15:10'));
      await advisor.runDecisionCycle();
      const sold = rows()[2];
      expect(terminal()).toMatchObject({
        action: 'EXIT',
        option,
        stopLoss,
        updatedStopLoss: raised,
      });
      expect(terminal().price).toBeCloseTo(Number(sold?.sellPrice), 2);
      // The same profit as in the stored text: at the sell price, after charges.
      expect(sold?.rationale).toContain(`about ${formatSignedInr(terminal().profitInr)}`);

      vi.setSystemTime(ist('2026-10-21', '15:14'));
      await advisor.runDecisionCycle();
      expect(terminal()).toMatchObject({ action: 'SKIP', option: null, stopLoss: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs for the terminal why nothing was bought, the score and the option it would have bought', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(ist('2026-10-21', '11:05'));
      const { advisor, logger } = await optionsAdvisorScenario();
      await advisor.runDecisionCycle();
      const [skip] = rows();
      const stored = skip?.marketSnapshot as unknown as {
        blockedBy: string[];
        leaning: { symbol: string; score: number };
      };
      const why = { blockedBy: ['entry-window'], score: 5 };
      expect(skip?.action).toBe('SKIP');
      expect(stored.blockedBy).toEqual(why.blockedBy);
      expect(stored.leaning).toMatchObject({ score: why.score, symbol: 'NIFTY26OCT25100CE' });
      const [logged] = logger.info.mock.calls.at(-1) ?? [];
      expect(logged).toMatchObject({ ...why, wouldBuy: 'NIFTY26OCT25100CE' });
      expect(logged?.terminal).toMatchObject({
        action: 'SKIP',
        option: null,
        skipped: { ...why, wouldBuy: 'NIFTY 27 OCT 25100 CE' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('second trade at 12:00, while the first is open', () => {
    const after = (hhmm: string) => new Date(ist('2026-10-21', hhmm).getTime() + 20_000);
    /** The 10:00 buy, still open and ₹20 up at the 12:00 cycle, which has just run. */
    async function atNoon(options: Parameters<typeof riderBuy>[0] = {}) {
      const scenario = await riderBuy(options);
      scenario.at(scenario.entry + 20);
      vi.setSystemTime(after('12:00'));
      await scenario.advisor.runDecisionCycle();
      const noon = rows().slice(1);
      return { ...scenario, noon, second: noon.find((row) => row.action === 'BUY') };
    }

    it('buys a second call beside the open one, with its own trade id and stop-loss', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { buy, noon, second } = await atNoon();
        expect(noon.map((row) => row.action)).toEqual(['HOLD', 'BUY']);
        expect(noon[0]).toMatchObject({ tuuid: buy?.tuuid });
        expect(second?.tuuid).toMatch(UUID);
        expect(second?.tuuid).not.toBe(buy?.tuuid);
        expect(second?.marketSnapshot.entry?.setup).toBe('vwap-rider');
        // The option nearest ₹200, while the first one was the option nearest ₹300.
        const asks = second?.marketSnapshot.entry?.candidates.map((item) => Number(item.ask)) ?? [];
        const nearest = (target: number) =>
          asks.reduce((best, ask) => (Math.abs(ask - target) < Math.abs(best - target) ? ask : best));
        expect(Number(second?.buyPrice)).toBe(nearest(200));
        expect(Number(second?.buyPrice)).not.toBe(nearest(300));
        expect(second?.symbol).not.toBe(buy?.symbol);
        expect(second?.rationale).toContain('the option priced nearest ₹200.00');
        expect(buy?.rationale).toContain('the option priced nearest ₹300.00');
        expect(second?.marketSnapshot.position?.premiumStop).toBeCloseTo(
          Math.floor((Number(second?.buyPrice) * 0.82) / 0.05 + 1e-9) * 0.05,
          2,
        );
        expect(second?.rationale).toContain(
          "at 12:00 PM, beside the open 10:00 AM trade, to ride the day's move: NIFTY futures were above",
        );
        expect(second?.rationale).toContain('(also at 12:15 PM, 12:20 PM and 12:25 PM)');
        expect(second?.rationale).not.toContain('10:15 AM');
        expect(second?.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
        expect((second?.rationale as string).length).toBeLessThanOrEqual(1_200);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not buy it at any other time, twice, or with secondTrade null', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, entry, at } = await riderBuy();
        at(entry + 20);
        for (const time of ['11:55', '12:05', '12:30']) {
          vi.setSystemTime(after(time));
          await advisor.runDecisionCycle();
        }
        expect(rows().map((row) => row.action)).toEqual(['BUY', 'HOLD', 'HOLD', 'HOLD']);

        createMany.mockClear();
        const twice = await atNoon();
        vi.setSystemTime(ist('2026-10-21', '12:04'));
        await twice.advisor.runDecisionCycle();
        expect(rows().filter((row) => row.action === 'BUY')).toHaveLength(2);

        createMany.mockClear();
        const { noon } = await atNoon({
          params: { ...riderOn, rider: { ...riderOn.rider, secondTrade: null } },
        });
        expect(noon.map((row) => row.action)).toEqual(['HOLD']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not buy it once the first is sold, also when the 12:00 review sells it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, setFuturesOverVwap } = await riderBuy();
        setFuturesOverVwap(-5);
        vi.setSystemTime(after('12:00'));
        await advisor.runDecisionCycle();
        expect(rows().map((row) => row.action)).toEqual(['BUY', 'EXIT']);
        expect(rows()[1]?.marketSnapshot.exit?.reason).toBe('vwap-cross');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not buy a put beside an open call', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // A strong day: the open call is not sold when futures fall under the average price.
        const { advisor, logger, setFuturesOverVwap } = await riderBuy({
          vixPct: 3,
          params: { ...riderOn, rider: { ...riderOn.rider, skipWhenSignalsAgainst: false } },
        });
        setFuturesOverVwap(-5);
        vi.setSystemTime(after('12:00'));
        await advisor.runDecisionCycle();
        expect(rows().map((row) => row.action)).toEqual(['BUY', 'HOLD']);
        expect(logger.info).toHaveBeenCalledWith(
          { reason: 'other-side' },
          'VWAP rider: no second trade.',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('sells each trade on its own, and the bot waits until both are sold', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, buy, second, setOptionPriceFactor, optionPrice } = await atNoon();
        // Prices fall under the second trade's stop-loss, but not under the first one's: that was
        // bought cheaper, before its ₹20 gain.
        const stop = second?.marketSnapshot.position?.premiumStop as number;
        const firstStop = buy?.marketSnapshot.position?.premiumStop as number;
        const factor = (stop - 2) / optionPrice(second?.symbol as string);
        expect(factor * optionPrice(buy?.symbol as string)).toBeGreaterThan(firstStop);
        setOptionPriceFactor(factor);
        vi.setSystemTime(after('12:05'));
        await advisor.runDecisionCycle();
        const later = rows().slice(3);
        expect(later.map((row) => [row.action, row.tuuid])).toEqual([
          ['HOLD', buy?.tuuid],
          ['EXIT', second?.tuuid],
        ]);
        expect(later[1]?.marketSnapshot.exit?.reason).toBe('stop-loss');
        // The first is still open, so the next cycle only holds it.
        vi.setSystemTime(after('12:35'));
        await advisor.runDecisionCycle();
        expect(rows().at(-1)).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
      } finally {
        vi.useRealTimers();
      }
    });

    it('sells both at 15:10 and sounds the siren for every buy and sale', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const siren = { play: vi.fn().mockResolvedValue(3) };
        const { advisor, buy, second } = await atNoon({ siren });
        expect(siren.play.mock.calls).toEqual([['BUY'], ['BUY']]);
        vi.setSystemTime(ist('2026-10-21', '15:10'));
        await advisor.runDecisionCycle();
        expect(siren.play.mock.calls).toEqual([['BUY'], ['BUY'], ['EXIT'], ['EXIT']]);
        const sales = rows().slice(3);
        expect(sales.map((row) => [row.action, row.tuuid])).toEqual([
          ['EXIT', buy?.tuuid],
          ['EXIT', second?.tuuid],
        ]);
        expect(advisor.getDecisionLoopStatus().tuuid).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores both after a restart, each with its own stop-loss and best price', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, buy, second, entry, at } = await atNoon();
        at(entry + 60);
        vi.setSystemTime(after('12:20'));
        await advisor.runDecisionCycle();
        const [first1220, second1220] = rows().slice(-2);
        readStoredRows();
        vi.setSystemTime(after('12:25'));
        const next = await optionsAdvisorScenario({ params: riderOn });
        next.setNiftyOpen(25_050);
        next.setOptionPriceFactor((entry + 55) / next.optionPrice(buy?.symbol as string));
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        const [first1225, second1225] = rows().slice(-2);
        expect([first1225?.tuuid, second1225?.tuuid]).toEqual([buy?.tuuid, second?.tuuid]);
        for (const [before, now] of [
          [first1220, first1225],
          [second1220, second1225],
        ] as const) {
          expect(now).toMatchObject({ action: 'HOLD', buyPrice: before?.buyPrice });
          expect(now?.marketSnapshot.position).toMatchObject({
            premiumStop: before?.marketSnapshot.position?.premiumStop,
            profitLockPrice: before?.marketSnapshot.position?.profitLockPrice,
          });
        }
        expect(first1225?.marketSnapshot.position?.profitLockPrice).not.toBeNull();
        expect(second1225?.marketSnapshot.position?.profitLockPrice).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores the one still open after the other was sold, also in the same option', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // Both nearest ₹300, so both buy the same option; only the trade ids keep them apart.
        const secondTrade = { checkMinute: 12 * 60, targetPremium: 300 };
        const params = { ...riderOn, rider: { ...riderOn.rider, secondTrade } };
        const { advisor, buy, second, setOptionPriceFactor, optionPrice } = await atNoon({ params });
        expect(second?.symbol).toBe(buy?.symbol);
        const stop = second?.marketSnapshot.position?.premiumStop as number;
        setOptionPriceFactor((stop - 2) / optionPrice(buy?.symbol as string));
        vi.setSystemTime(after('12:05'));
        await advisor.runDecisionCycle();
        expect(rows().at(-1)).toMatchObject({ action: 'EXIT', tuuid: second?.tuuid });
        readStoredRows();
        vi.setSystemTime(after('12:10'));
        const next = await optionsAdvisorScenario({ params });
        next.setOptionPriceFactor((stop + 5) / next.optionPrice(buy?.symbol as string));
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        expect(rows().at(-1)).toMatchObject({ action: 'HOLD', tuuid: buy?.tuuid });
        expect(rows().filter((row) => row.action === 'HOLD' && row.tuuid === second?.tuuid)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sells both at once on the next start when they were left open overnight', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { buy, second } = await atNoon();
        readStoredRows();
        vi.setSystemTime(new Date(ist('2026-10-22', '09:20').getTime() + 20_000));
        const next = await optionsAdvisorScenario({ params: riderOn });
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        const sales = rows().filter((row) => row.action === 'EXIT');
        expect(sales.map((row) => row.tuuid)).toEqual([buy?.tuuid, second?.tuuid]);
        expect(sales.every((row) => row.marketSnapshot.exit?.reason === 'stale-position')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('beside an open bot trade (2026-12-30)', () => {
    const after = (hhmm: string) => new Date(ist('2026-10-21', hhmm).getTime() + 20_000);
    /** The bot's own call, bought at 9:50 and still open, and the 10:00 cycle, which has just run. */
    async function atTen(
      options: {
        params?: StrategyParams;
        siren?: { play: (kind: 'BUY' | 'EXIT') => Promise<number> };
        /** The bot's option price at 10:00, from its buy price. */
        moved?: number;
        candles?: ReturnType<typeof niftyTurned>;
      } = {},
    ) {
      vi.setSystemTime(after('09:50'));
      const scenario = await optionsAdvisorScenario({
        params: options.params ?? riderOn,
        ...(options.siren ? { siren: options.siren } : {}),
      });
      scenario.setNiftyOpen(25_050);
      if (options.candles) {
        scenario.getMinuteCandles.mockImplementation(options.candles);
      }
      await scenario.advisor.startDecisionLoop(['NIFTY']);
      scenario.advisor.stop();
      const bot = rows()[0];
      expect(bot).toMatchObject({ action: 'BUY', marketSnapshot: { entry: { setup: 'bot' } } });
      const entry = Number(bot?.buyPrice);
      const at = (price: number) =>
        scenario.setOptionPriceFactor((price - 0.1) / scenario.optionPrice(bot?.symbol as string));
      at(entry + (options.moved ?? 0));
      const cycle = async (hhmm: string) => {
        const before = rows().length;
        vi.setSystemTime(after(hhmm));
        await scenario.advisor.runDecisionCycle();
        return rows().slice(before);
      };
      const ten = await cycle('10:00');
      const rider = ten.find((row) => row.action === 'BUY');
      return { ...scenario, bot, entry, at, cycle, ten, rider };
    }
    const actions = (list: RiderRow[]) => list.map((row) => [row.action, row.tuuid]);

    it('logs whose trade each line is about, also with both open', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { logger, entry, at, cycle } = await atTen();
        at(entry - 25);
        await cycle('10:05');
        const lines = logger.info.mock.calls.flatMap(([details]) =>
          details?.terminal ? [[details.action, details.terminal.trader, details.setup]] : [],
        );
        expect(lines).toEqual([
          ['BUY', 'Bot', 'bot'],
          ['HOLD', 'Bot', 'bot'],
          ['BUY', 'Rider', 'vwap-rider'],
          ['EXIT', 'Bot', 'bot'],
          ['HOLD', 'Rider', 'vwap-rider'],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys at 10:00 all the same, even the same option, and each is sold on its own', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const siren = { play: vi.fn().mockResolvedValue(3) };
        const { advisor, bot, rider, entry, at, cycle, ten } = await atTen({ siren });
        expect(actions(ten)).toEqual([
          ['HOLD', bot?.tuuid],
          ['BUY', rider?.tuuid],
        ]);
        expect(rider?.marketSnapshot.entry?.setup).toBe('vwap-rider');
        expect(rider?.symbol).toBe(bot?.symbol);
        expect(rider?.tuuid).toMatch(UUID);
        expect(rider?.tuuid).not.toBe(bot?.tuuid);
        // 28 NIFTY points for the bot (about ₹20 on this option), 18% for the rider.
        expect(bot?.marketSnapshot.position?.premiumStop).toBeCloseTo(entry - 20.31, 1);
        expect(rider?.marketSnapshot.position?.premiumStop).toBeCloseTo(entry * 0.82, 0);

        // Under the bot's stop only: the rider's trade goes on, and the bot buys nothing beside it.
        at(entry - 25);
        const five = await cycle('10:05');
        expect(actions(five)).toEqual([
          ['EXIT', bot?.tuuid],
          ['HOLD', rider?.tuuid],
        ]);
        expect(five[0]?.marketSnapshot.exit?.reason).toBe('stop-loss');
        expect(advisor.getDecisionLoopStatus().tuuid).toBe(rider?.tuuid);
        at(entry);
        for (const hhmm of ['10:20', '10:40']) {
          expect(actions(await cycle(hhmm))).toEqual([['HOLD', rider?.tuuid]]);
        }
        expect(siren.play.mock.calls).toEqual([['BUY'], ['BUY'], ['EXIT']]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys at 10:00 when that same review sells the bot trade', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { bot, rider, ten } = await atTen({ moved: -25 });
        expect(actions(ten)).toEqual([
          ['EXIT', bot?.tuuid],
          ['BUY', rider?.tuuid],
        ]);
        expect(rider?.marketSnapshot.entry?.setup).toBe('vwap-rider');
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys its second trade at 12:00 too, so three can be open', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // ₹20 up: the bot's profit lock is on, so its trade is open until the price falls back.
        const { bot, rider, entry, at, cycle } = await atTen();
        at(entry + 20);
        expect(actions(await cycle('10:05'))).toEqual([
          ['HOLD', bot?.tuuid],
          ['HOLD', rider?.tuuid],
        ]);
        const noon = await cycle('12:00');
        const second = noon.at(-1);
        expect(actions(noon)).toEqual([
          ['HOLD', bot?.tuuid],
          ['HOLD', rider?.tuuid],
          ['BUY', second?.tuuid],
        ]);
        expect(new Set([bot?.tuuid, rider?.tuuid, second?.tuuid]).size).toBe(3);
        expect(second?.rationale).toContain('beside the open 10:00 AM trade');
        expect(second?.rationale).toContain('the option priced nearest ₹200.00');
      } finally {
        vi.useRealTimers();
      }
    });

    it('is still held back where NIFTY turned before, without a SKIP, and buys the turn', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { bot, ten, cycle, logger, setNiftySpot } = await atTen({
          candles: niftyTurned({ down: [24_990, 25_010] }),
        });
        // A SKIP is stored only while no trade is open, so the log alone says why.
        expect(actions(ten)).toEqual([['HOLD', bot?.tuuid]]);
        expect(logger.info).toHaveBeenCalledWith(
          { reason: 'turn-level', index: 'NIFTY', side: 'CE', turns: [24_990, 25_010] },
          'VWAP rider: no trade.',
        );
        // The fall that sells the bot's call is the turn: the put is bought in the same review.
        setNiftySpot(24_950);
        const five = await cycle('10:05');
        expect(actions(five)).toEqual([
          ['EXIT', bot?.tuuid],
          ['BUY', five[1]?.tuuid],
        ]);
        expect(five[1]).toMatchObject({
          marketSnapshot: {
            entry: { setup: 'vwap-rider', reversal: { side: 'PE', from: 25_000 } },
          },
        });
        expect(five[1]?.symbol).toMatch(/PE$/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores both after a restart, and does not buy again inside the 10:00 slot', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { bot, rider } = await atTen();
        readStoredRows();
        vi.setSystemTime(after('10:03'));
        const next = await optionsAdvisorScenario({ params: riderOn });
        next.setNiftyOpen(25_050);
        const before = rows().length;
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        const restored = rows().slice(before);
        expect(actions(restored)).toEqual([
          ['HOLD', bot?.tuuid],
          ['HOLD', rider?.tuuid],
        ]);
        expect(restored.map((row) => row.marketSnapshot.position)).toMatchObject([
          { setup: 'bot', premiumStop: bot?.marketSnapshot.position?.premiumStop },
          { setup: 'vwap-rider', premiumStop: rider?.marketSnapshot.position?.premiumStop },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys only in an index the loop was started for, not in the one of an older bot trade', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(after('09:50'));
        const first = await optionsAdvisorScenario({ params: riderOn });
        await first.advisor.startDecisionLoop(['NIFTY']);
        first.advisor.stop();
        const bot = rows()[0];
        readStoredRows();
        vi.setSystemTime(after('10:00'));
        // Bank NIFTY has no prices here, so the rider has nothing to buy.
        const next = await optionsAdvisorScenario({ params: riderOn });
        await next.advisor.startDecisionLoop(['BANKNIFTY']);
        next.advisor.stop();
        expect(actions(rows().slice(1))).toEqual([['HOLD', bot?.tuuid]]);
        expect(rows()[1]?.marketSnapshot.readings?.map((item) => item.index)).toEqual([
          'NIFTY',
          'BANKNIFTY',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('where NIFTY already turned this month (2026-12-30)', () => {
    // The bot's daily trades are used up, so only the rider can buy.
    const riderAlone: StrategyParams = { ...riderOn, maxTradesPerDay: 0 };
    // NIFTY is at 25,000 in these tests unless they move it.
    const turnedDownHere = niftyTurned({ down: [24_990, 25_010] });
    const stillFlat = (row: RiderRow | undefined) =>
      expect(row).toMatchObject({ action: 'SKIP', symbol: 'NIFTY26OCTFUT' });

    it('buys no call at 10:00 where NIFTY turned down twice, and says so in the SKIP', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { buy: skip, logger } = await riderBuy({
          params: riderAlone,
          candles: turnedDownHere,
        });
        expect(rows()).toHaveLength(1);
        stillFlat(skip);
        expect(skip?.rationale).toContain(
          'The rider did not buy a call: NIFTY (25,000) is within 25 points of 2 levels where it ' +
            'already turned down this month (24,990 and 25,010). If it falls 50 points by 12:00 PM, ' +
            'the rider buys a put instead.',
        );
        expect(skip?.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
        expect(logger.info).toHaveBeenCalledWith(
          { reason: 'turn-level', index: 'NIFTY', side: 'CE', turns: [24_990, 25_010] },
          'VWAP rider: no trade.',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys the put once NIFTY has fallen 50 points, not 49', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const siren = { play: vi.fn().mockResolvedValue(3) };
        const { advisor, setNiftySpot, getMinuteCandles } = await riderBuy({
          params: riderAlone,
          // The two lows are where it buys the put: they do not hold back a reversal.
          candles: niftyTurned({ down: [24_990, 25_010], up: [24_945, 24_955] }),
          siren,
        });
        setNiftySpot(24_951);
        stillFlat(await reviewAt(advisor, '10:05'));
        expect(siren.play).not.toHaveBeenCalled();
        setNiftySpot(24_950);
        const put = await reviewAt(advisor, '10:10');
        expect(put).toMatchObject({
          action: 'BUY',
          marketSnapshot: {
            entry: {
              setup: 'vwap-rider',
              reversal: { side: 'PE', from: 25_000, minute: 600, turns: [24_990, 25_010] },
            },
          },
        });
        expect(put?.symbol).toMatch(/PE$/);
        expect(put?.tuuid).toMatch(UUID);
        expect(siren.play.mock.calls).toEqual([['BUY']]);
        // Its option price, stop-loss and exits are the usual ones of a 10:00 trade.
        const entry = Number(put?.buyPrice);
        const gaps = put!.marketSnapshot.entry!.candidates.map((item) => Math.abs(item.ask - 300));
        expect(Math.abs(entry - 300)).toBe(Math.min(...gaps));
        expect(put?.marketSnapshot.position?.premiumStop).toBeCloseTo(
          Math.floor((entry * 0.82) / 0.05 + 1e-9) * 0.05,
          2,
        );
        expect(put?.rationale).toContain(
          'at 10:10 AM to ride a turn: NIFTY stood at 25,000 at 10:00 AM, near 2 levels where it ' +
            'already turned down this month (24,990 and 25,010), so no call was bought, and has ' +
            'fallen at least 50 points since.',
        );
        expect(put?.rationale).toContain('the option priced nearest ₹300.00');
        expect(put?.rationale).toContain('until 10:25 AM) only that stop-loss can sell it');
        expect(put?.rationale).not.toMatch(/\b(VWAP|EMA|RSI|PCR|OI|delta|IV)\b/i);
        expect((put?.rationale as string).length).toBeLessThanOrEqual(1_200);
        // The big stocks were not asked for: only NIFTY's candles were read.
        expect(new Set(getMinuteCandles.mock.calls.map(([token]) => token))).toEqual(
          new Set([NIFTY_TOKEN]),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys no put where NIFTY turned up twice, and then the call once it has risen', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const params = {
          ...riderAlone,
          rider: { ...riderAlone.rider, skipWhenSignalsAgainst: false },
        };
        const scenario = await optionsAdvisorScenario({ params });
        scenario.getMinuteCandles.mockImplementation(niftyTurned({ up: [24_980, 25_020] }));
        scenario.setFuturesOverVwap(-5);
        // A strong day for two reasons (VIX +3%, a 0.6% opening gap): the longest BUY text.
        scenario.setVixPct(3);
        vi.setSystemTime(ist('2026-10-21', '10:00'));
        await scenario.advisor.startDecisionLoop(['NIFTY']);
        scenario.advisor.stop();
        stillFlat(rows()[0]);
        expect(rows()[0]?.rationale).toContain(
          'The rider did not buy a put: NIFTY (25,000) is within 25 points of 2 levels where it ' +
            'already turned up this month (24,980 and 25,020). If it rises 50 points by 12:00 PM, ' +
            'the rider buys a call instead.',
        );
        // A fall is the way the put would have gone: nothing to buy on.
        scenario.setNiftySpot(24_940);
        stillFlat(await reviewAt(scenario.advisor, '10:05'));
        scenario.setNiftySpot(25_050);
        const call = await reviewAt(scenario.advisor, '10:10');
        expect(call).toMatchObject({ action: 'BUY' });
        expect(call?.symbol).toMatch(/CE$/);
        expect(call?.rationale).toContain('so no put was bought, and has risen at least 50 points');
        expect((call?.rationale as string).length).toBeLessThanOrEqual(1_200);
        expect(call?.rationale).toMatch(/every 5 minutes, and this level moves with it\.$/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits 2 hours at most', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const late = await riderBuy({ params: riderAlone, candles: turnedDownHere });
        stillFlat(await reviewAt(late.advisor, '12:00'));
        late.setNiftySpot(24_900);
        stillFlat(await reviewAt(late.advisor, '12:05'));

        createMany.mockClear();
        const inTime = await riderBuy({ params: riderAlone, candles: turnedDownHere });
        inTime.setNiftySpot(24_900);
        expect(await reviewAt(inTime.advisor, '12:00')).toMatchObject({ action: 'BUY' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('tries once: with no option to buy at the turn, it does not buy later', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, setNiftySpot, setOptionPriceFactor } = await riderBuy({
          params: riderAlone,
          candles: turnedDownHere,
        });
        setNiftySpot(24_940);
        // Every option is almost worthless, so none passes the checks.
        setOptionPriceFactor(0.001);
        stillFlat(await reviewAt(advisor, '10:05'));
        setOptionPriceFactor(1);
        stillFlat(await reviewAt(advisor, '10:10'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits for no turn any more once a cycle in the 10:00 slot buys the call after all', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, setNiftySpot, setFuturesOverVwap } = await riderBuy({
          params: riderAlone,
          candles: niftyTurned({ down: [24_980, 25_010] }),
        });
        stillFlat(rows()[0]);
        // 26 points over the lower of the two highs: one is not enough.
        setNiftySpot(25_006);
        const call = await reviewAt(advisor, '10:03');
        expect(call).toMatchObject({ action: 'BUY' });
        expect(call?.symbol).toMatch(/CE$/);
        setFuturesOverVwap(-5);
        expect(await reviewAt(advisor, '10:30')).toMatchObject({ action: 'EXIT' });
        setNiftySpot(24_900);
        stillFlat(await reviewAt(advisor, '10:35'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys the turn beside a trade the bot has bought since', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // Futures under the average price: the rider wants a put, the bot buys its own call.
        const scenario = await optionsAdvisorScenario({
          params: { ...riderOn, rider: { ...riderOn.rider, skipWhenSignalsAgainst: false } },
        });
        scenario.getMinuteCandles.mockImplementation(niftyTurned({ up: [24_980, 25_020] }));
        scenario.setFuturesOverVwap(-5);
        vi.setSystemTime(ist('2026-10-21', '10:00'));
        await scenario.advisor.startDecisionLoop(['NIFTY']);
        scenario.advisor.stop();
        const bot = rows()[0];
        expect(bot).toMatchObject({ action: 'BUY', marketSnapshot: { entry: { setup: 'bot' } } });
        scenario.setNiftySpot(25_060);
        await reviewAt(scenario.advisor, '10:05');
        expect(rows().map((row) => row.action)).toEqual(['BUY', 'HOLD', 'BUY']);
        expect(rows()[1]).toMatchObject({ tuuid: bot?.tuuid });
        expect(rows()[2]).toMatchObject({
          marketSnapshot: { entry: { setup: 'vwap-rider', reversal: { from: 25_000 } } },
        });
        expect(rows()[2]?.tuuid).not.toBe(bot?.tuuid);
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys no second call at 12:00 either, and the put near ₹200 once the first is sold', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const { advisor, buy, at, entry, logger, setNiftySpot, setFuturesOverVwap } =
          await riderBuy({
            params: riderAlone,
            candles: niftyTurned({ down: [25_090, 25_110] }),
          });
        // 100 points under those highs at 10:00: the first call is bought as usual.
        expect(buy).toMatchObject({ action: 'BUY' });
        at(entry + 20);
        setNiftySpot(25_100);
        await reviewAt(advisor, '12:00');
        expect(rows().map((row) => row.action)).toEqual(['BUY', 'HOLD']);
        expect(logger.info).toHaveBeenCalledWith(
          { reason: 'turn-level', index: 'NIFTY', side: 'CE', turns: [25_090, 25_110] },
          'VWAP rider: no second trade.',
        );
        // NIFTY has made the turn, but the first call is open until its 12:30 check.
        setNiftySpot(25_040);
        expect(await reviewAt(advisor, '12:25')).toMatchObject({ action: 'HOLD' });
        setFuturesOverVwap(-5);
        expect(await reviewAt(advisor, '12:30')).toMatchObject({
          action: 'EXIT',
          tuuid: buy?.tuuid,
        });
        const put = await reviewAt(advisor, '12:35');
        expect(put).toMatchObject({
          action: 'BUY',
          marketSnapshot: { entry: { reversal: { side: 'PE', from: 25_100, second: true } } },
        });
        const gaps = put!.marketSnapshot.entry!.candidates.map((item) => Math.abs(item.ask - 200));
        expect(Math.abs(Number(put?.buyPrice) - 200)).toBe(Math.min(...gaps));
        expect(put?.rationale).toContain('the option priced nearest ₹200.00');
      } finally {
        vi.useRealTimers();
      }
    });

    it('still waits for the turn after a restart', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await riderBuy({ params: riderAlone, candles: turnedDownHere });
        readStoredRows();
        vi.setSystemTime(ist('2026-10-21', '10:07'));
        const next = await optionsAdvisorScenario({ params: riderAlone });
        next.getMinuteCandles.mockImplementation(turnedDownHere);
        next.setNiftySpot(24_960);
        await next.advisor.startDecisionLoop(['NIFTY']);
        next.advisor.stop();
        stillFlat(rows().at(-1));
        next.setNiftySpot(24_950);
        expect(await reviewAt(next.advisor, '10:10')).toMatchObject({
          action: 'BUY',
          marketSnapshot: { entry: { setup: 'vwap-rider', reversal: { from: 25_000 } } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('buys its call as before when the candles cannot be read, or with the rule off', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const unread = await riderBuy({
          params: riderAlone,
          candles: async () => {
            throw new Error('timeout');
          },
        });
        expect(unread.buy).toMatchObject({ action: 'BUY' });
        expect(unread.buy?.symbol).toMatch(/CE$/);
        expect(unread.logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ index: 'NIFTY' }),
          'Index 1-minute candles failed; this check trades without the levels where the index turned.',
        );

        createMany.mockClear();
        const off = await riderBuy({
          params: { ...riderAlone, rider: { ...riderAlone.rider, blockAtTurnLevels: false } },
          candles: turnedDownHere,
        });
        expect(off.buy).toMatchObject({ action: 'BUY', symbol: unread.buy?.symbol });
        expect(off.getMinuteCandles.mock.calls.map(([token]) => token)).not.toContain(NIFTY_TOKEN);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('keeps the rider rules for a trade restored after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { buy, entry } = await riderBuy();
      findFirst
        .mockResolvedValueOnce({
          symbol: buy?.symbol,
          action: 'BUY',
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          decidedAt: ist('2026-10-21', '10:00'),
          currentPrice: entry,
          tuuid: buy?.tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-21', '10:00'),
          decidedAt: ist('2026-10-21', '10:00'),
          buyPrice: entry,
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          tuuid: buy?.tuuid,
        });
      vi.setSystemTime(new Date(ist('2026-10-21', '10:05').getTime() + 20_000));
      const second = await optionsAdvisorScenario({ params: riderOn });
      // −12%: past the bot's stop, inside the rider's 18%.
      second.setOptionPriceFactor((entry * 0.88 - 0.1) / second.optionPrice(buy?.symbol as string));
      await second.advisor.startDecisionLoop(['NIFTY']);
      second.advisor.stop();
      expect(rows().at(-1)).toMatchObject({
        action: 'HOLD',
        tuuid: buy?.tuuid,
        marketSnapshot: {
          position: { setup: 'vwap-rider', premiumStop: buy?.marketSnapshot.position?.premiumStop },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a strong-day rider trade off the VWAP exit, and its 2 lots, after a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { buy, entry } = await riderBuy({ vixPct: 3, params: riderTwoLots });
      findFirst
        .mockResolvedValueOnce({
          symbol: buy?.symbol,
          action: 'BUY',
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          decidedAt: ist('2026-10-21', '10:00'),
          currentPrice: entry,
          tuuid: buy?.tuuid,
        })
        .mockResolvedValueOnce({
          asOf: ist('2026-10-21', '10:00'),
          decidedAt: ist('2026-10-21', '10:00'),
          buyPrice: entry,
          instrumentToken: buy?.instrumentToken,
          marketSnapshot: buy?.marketSnapshot,
          tuuid: buy?.tuuid,
        });
      // Restarted at the 10:30 mark on a normal-VIX reading, futures under VWAP.
      vi.setSystemTime(new Date(ist('2026-10-21', '10:30').getTime() + 20_000));
      const second = await optionsAdvisorScenario({ params: riderOn });
      second.setOptionPriceFactor((entry - 0.1) / second.optionPrice(buy?.symbol as string));
      second.setFuturesOverVwap(-5);
      await second.advisor.startDecisionLoop(['NIFTY']);
      second.advisor.stop();
      expect(rows().at(-1)).toMatchObject({
        action: 'HOLD',
        tuuid: buy?.tuuid,
        marketSnapshot: { position: { setup: 'vwap-rider', riderStrongDay: true, lotSize: 130 } },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LiveMarketFeed.stockMoves: how far the biggest stocks moved from 9:30 to 10:00', () => {
  const day = '2026-10-21';
  const since = ist(day, '09:30');
  const until = ist(day, '10:00');
  const symbols = Object.keys(DEFAULT_STRATEGY.rider.bigStocks!.weights);
  const tokenOf = (symbol: string) => findKiteInstrument(symbol)!.instrumentToken;
  const candle = (hhmm: string, close: number) => ({
    t: ist(day, hhmm).toISOString(),
    o: close,
    h: close,
    l: close,
    c: close,
    v: 100,
  });
  // Up 1%, from 100 at 9:30 to 101 at 10:00. The 9:30 candle ends after 9:30 and the 10:00 candle
  // is still forming, so neither may count; with either one the stock would look down.
  const candles = [
    candle('09:15', 90),
    candle('09:29', 100),
    candle('09:30', 103),
    candle('09:59', 101),
    candle('10:00', 80),
  ];
  function feedWith(read: (token: number) => Promise<object[]>) {
    const getMinuteCandles = vi.fn(read);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const feed = new LiveMarketFeed({
      kite: { getMinuteCandles } as never,
      news: {} as never,
      logger,
    });
    return { feed, getMinuteCandles, logger };
  }

  it('compares the last price before 9:30 with the last price before 10:00', async () => {
    const { feed, getMinuteCandles } = feedWith(async () => candles);
    const moves = await feed.stockMoves(symbols, since, until, 8);
    expect(Object.keys(moves)).toEqual(symbols);
    expect(moves.HDFCBANK).toBeCloseTo(1, 10);
    expect(getMinuteCandles).toHaveBeenCalledWith(
      tokenOf('HDFCBANK'),
      '2026-10-21 00:00:00',
      '2026-10-21 10:00:00',
    );
  });

  it('leaves out a stock with no prices, with old prices, or whose request failed', async () => {
    const { feed, logger } = feedWith(async (token) => {
      if (token === tokenOf('RELIANCE')) {
        throw new Error('timeout');
      }
      if (token === tokenOf('INFY')) {
        return [];
      }
      // SBI's prices stop at 9:50.
      return token === tokenOf('SBIN') ? [candle('09:29', 100), candle('09:50', 101)] : candles;
    });
    const moves = await feed.stockMoves(symbols, since, until, 7);
    expect(symbols.filter((symbol) => !(symbol in moves))).toEqual(['RELIANCE', 'SBIN', 'INFY']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('stops asking once fewer than 8 of the 10 can still be read', async () => {
    const { feed, getMinuteCandles } = feedWith(async () => []);
    expect(await feed.stockMoves(symbols, since, until, 8)).toEqual({});
    expect(getMinuteCandles).toHaveBeenCalledTimes(3);
  });
});

describe("LiveMarketFeed.monthMinuteBars: NIFTY's 1-minute candles of the month", () => {
  const candle = (at: Date) => ({ t: at.toISOString(), o: 1, h: 1, l: 1, c: 1, v: 0 });
  const earlier = [ist('2026-12-29', '15:29'), ist('2026-12-30', '15:29')].map(candle);
  const today = ['09:15', '09:16', '09:17'].map((hhmm) => candle(ist('2026-12-31', hhmm)));
  function feedWith(getMinuteCandles: ReturnType<typeof vi.fn>) {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const feed = new LiveMarketFeed({
      kite: { getMinuteCandles } as never,
      news: {} as never,
      logger,
    });
    return { feed, logger };
  }

  it('reads the earlier days once a day, then only today, and leaves out the forming candle', async () => {
    const read = vi.fn(async (_token: number, from: string) => {
      const since = ist(from.slice(0, 10), '00:00').toISOString();
      return [...earlier, ...today].filter((bar) => bar.t >= since);
    });
    const { feed, logger } = feedWith(read);
    const now = new Date(ist('2026-12-31', '09:17').getTime() + 20_000);
    const first = await feed.monthMinuteBars('NIFTY', now);
    expect(first).toEqual([...earlier, ...today.slice(0, 2)]);
    expect(await feed.monthMinuteBars('NIFTY', now)).toEqual(first);
    // From a week before the 1st, so a level of the 1st shows how NIFTY came to it.
    expect(read.mock.calls).toEqual([
      [NIFTY_TOKEN, '2026-11-24 00:00:00', '2026-12-31 09:17:20'],
      [NIFTY_TOKEN, '2026-12-31 00:00:00', '2026-12-31 09:17:20'],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('gives nothing when the request fails, and asks for all of it again at the next check', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(earlier);
    const { feed, logger } = feedWith(read);
    const now = ist('2026-12-31', '10:00');
    expect(await feed.monthMinuteBars('NIFTY', now)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(await feed.monthMinuteBars('NIFTY', now)).toEqual(earlier);
    expect(read.mock.calls.map((call) => call[1])).toEqual([
      '2026-11-24 00:00:00',
      '2026-11-24 00:00:00',
    ]);
  });

  it('warns once a day when there are no candles from earlier days', async () => {
    const { feed, logger } = feedWith(vi.fn().mockResolvedValue(today));
    const now = ist('2026-12-31', '10:00');
    expect(await feed.monthMinuteBars('NIFTY', now)).toEqual(today);
    await feed.monthMinuteBars('NIFTY', new Date(now.getTime() + 5 * 60_000));
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('filterSnapshotsToSymbols', () => {
  it('keeps only watchlist names from Kite JSONL snapshots', () => {
    const filtered = filterSnapshotsToSymbols(
      [
        {
          ts: '2026-08-21T10:15:00.000Z',
          instruments: [
            { tradingsymbol: 'RELIANCE', lastPrice: 1400 },
            { tradingsymbol: 'TCS', lastPrice: 3000 },
          ],
        },
      ],
      new Set(['RELIANCE']),
    );
    expect(filtered[0]?.instruments).toEqual([{ tradingsymbol: 'RELIANCE', lastPrice: 1400 }]);
  });
});
