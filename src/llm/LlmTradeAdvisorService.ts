import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { KiteBroker } from '../broker/KiteBroker.js';
import type { SessionLogger } from '../broker/kite/KiteTickerStream.js';
import { config } from '../config.js';
import type { SessionInstrument } from '../domain.js';
import {
  getCatalogTradingsymbols,
  loadKiteInstruments,
  lookupSessionStartInstruments,
  type KiteInstrumentRef,
} from '../instruments/kiteInstruments.js';
import { completeJsonWithRetry, type LlmChatClient } from './llmChatClient.js';
import {
  buildOptionsUniverseMessages,
  buildUniverseMessages,
  UNIVERSE_MAX_OUTPUT_TOKENS,
} from './prompts.js';
import {
  clampWatchlistToTop,
  dropIncludesNotPassing,
  intersectWatchlistWithCatalog,
  universeSuggestionSchema,
  type UniverseSuggestion,
} from './schemas.js';
import {
  findDecisionsSince,
  findOpenTrades,
  formatIstTimestamp,
  persistDecisions,
  writeUniverseFile,
  type DecisionMeta,
  type DecisionRowInput,
  type OpenTradeRecord,
} from './decisionStore.js';
import type { DecisionRunLock } from './decisionRunLock.js';
import {
  UNIVERSE_BAR_LOOKBACK_DAYS,
  UNIVERSE_MIN_BARS_FOR_MOMENTUM,
  addCalendarDays,
  computeFetchWindow,
  istYmd,
  ymdToUtcDate,
} from '../universe/dates.js';
import {
  mergeKnowledge,
  readLatestKnowledge,
  writeKnowledgeFile,
} from '../universe/knowledgeStore.js';
import {
  diversifyByCorrelation,
  screenUniverse,
  UNIVERSE_MAX_INCLUDES,
} from '../universe/universeScreen.js';
import type { DailyBar } from '../universe/types.js';
import {
  INDEX_OPTION_NAMES,
  indexNameFromOptionSymbol,
  loadIndexUnderlyings,
  optionSideFromSymbol,
  type IndexOptionName,
} from '../instruments/kiteIndexUnderlyings.js';
import {
  OPTIONS_MAX_INCLUDES,
  indexOptionBias,
  pickOptionContracts,
  screenIndexOptions,
  toSessionInstruments,
  toUniverseCandidates,
  type OptionQuote,
  type OptionScreenRow,
} from '../options/optionsScreen.js';
import {
  DEFAULT_GREEKS_IV_ALGORITHM,
  IV_HV_SKIP_THRESHOLD,
  computeOptionGreeks,
  parseGreeksIvAlgorithm,
  strikeFromOptionSymbol,
  type GreeksIvAlgorithmId,
  type OptionContractMeta,
} from '../options/greeksIv.js';
import type { NewsService } from '../news/NewsService.js';
import type { UniverseBook } from '../universe/types.js';
import type { MarketQuote } from '../broker/KiteBroker.js';
import { LiveMarketFeed, type MarketView } from '../services/LiveMarketFeed.js';
import type { SirenPlayer } from '../services/siren.js';
import { optionName, type SkippedBuy, type TerminalDecision } from '../services/terminalLog.js';
import {
  formatIstWallClock,
  istClock,
  istDayStart,
  istTimeOnDay,
  minutesBetween,
  msUntilNextCycle,
} from '../strategy/clock.js';
import { trailStopSpot } from '../strategy/chart.js';
import {
  buildCandidates,
  type CandidateRejection,
  type ChainQuote,
  type ContractCandidate,
} from '../strategy/contracts.js';
import {
  checkPositionExit,
  checkStopOrder,
  isRiderTrade,
  profitLockLevelInr,
  riderLockPrice,
  stopReason,
  stopTriggerPrice,
  decideEntry,
  riderTradesToday,
  summarizeDay,
  type DayRow,
  type ExitCheck,
  type ExitReason,
  type GateId,
  type Leaning,
  type OpenPosition,
  type TradeSetup,
} from '../strategy/decisionEngine.js';
import { pctChange, type CandlePatternName, type OptionSide } from '../strategy/indicators.js';
import {
  paramsVersion,
  strategyParams,
  tunableValues,
  type StrategyParams,
} from '../strategy/params.js';
import {
  describeBigStocksSkip,
  describeBuy,
  describeContract,
  describeExit,
  describeHold,
  describeRiderBuy,
  describeRiderHold,
  describeSkip,
  describeTurnLevelSkip,
  describeUnrestorableExit,
  describeZoneSkip,
} from '../strategy/rationale.js';
import {
  bigStocksAgainst,
  bigStocksShare,
  checkRiderExit,
  decideRiderEntry,
  decideSecondRiderEntry,
  riderLots,
  riderPremiumStop,
  riderStrongDayReasons,
  riderSwitch,
  riderWallNow,
  riderWallReached,
  riderWallTarget,
  secondTradeParams,
  type RiderEntryDecision,
  type RiderStrongDayReason,
} from '../strategy/vwapRider.js';
import { readIndex, SIGNAL_NAMES, type IndexReading } from '../strategy/signals.js';
import type { TrendDay } from '../strategy/trendDay.js';
import {
  findTurnLevels,
  reversalDue,
  turnAgainst,
  type TurnLevel,
  type WaitingReversal,
} from '../strategy/turnLevels.js';
import {
  parseDecisionSnapshot,
  SNAPSHOT_SCHEMA,
  type DecisionSnapshot,
} from '../strategy/snapshot.js';
import {
  decideZoneEntry,
  readAnalystLevels,
  weekMonday,
  type AnalystLevels,
  type WeekLevels,
  type Zone,
} from '../strategy/zoneReversal.js';
import { analystLevelReached, analystLevelTarget } from '../strategy/analystLevelExit.js';
import { estimateOptionsRoundTripCost } from './optionTradeCosts.js';

/** Read-only Kite access; order placement is deliberately not part of this type. */
export type MarketDataBroker = Pick<
  KiteBroker,
  | 'getQuotes'
  | 'getNfoIndexOptions'
  | 'getDailyCandles'
  | 'getDayInstruments'
  | 'getFiveMinuteCandles'
  | 'getMinuteCandles'
>;

export type LlmTradeAdvisorOptions = {
  llm: LlmChatClient;
  news: Pick<NewsService, 'fetchIndexNews' | 'fetchNewsForRange'>;
  kite: MarketDataBroker;
  logger: SessionLogger;
  /** Clock for the decision path; a simulation passes its virtual clock. */
  now?: () => Date;
  /** Set for a simulated replay: rows are stored flagged under this run id. */
  simulationId?: string;
  /** Shared with the simulator so only one decision run is active at a time. */
  runLock?: DecisionRunLock;
  /** Strategy settings; defaults to `strategyParams` from the environment. */
  params?: StrategyParams;
  /** Sounds on every stored BUY and EXIT (live loop only; replays are not given one). */
  siren?: Pick<SirenPlayer, 'play'>;
  /** Analyst levels for zone reversals; defaults to the file at `ANALYST_LEVELS_PATH`. */
  analystLevels?: AnalystLevels;
};

/** The stop-loss order is checked this often between cycles. */
const MONITOR_INTERVAL_MS = 15_000;

/** The bot's hours, daily limits and wait after a sale also hold back its reversal trades. */
const REVERSAL_GATES: readonly GateId[] = [
  'entry-window',
  'daily-trade-limit',
  'daily-loss-limit',
  'day-in-profit',
  'cooldown',
];

/** Window searched for the last 5-minute bar before the square-off of a stale position. */
const SQUARE_OFF_LOOKBACK_MS = 30 * 60_000;

/** An open trade; `tuuid` ties its BUY, HOLDs and EXIT rows together. */
type OpenTrade = OpenPosition & {
  tuuid: string;
  /** The stop-loss order has seen every trade before this time; raising the stop moves it to now. */
  stopCheckedFrom: Date;
  /** When the stop-loss order triggered without filling; null while it rests or once sold. */
  stopTriggeredAt: Date | null;
};

/** What `logDecision` needs of a trade: its price at the decision, and its profit or loss (₹). */
type LoggedTrade = { position: OpenTrade; price: number | null; profitInr: number | null };

const EMPTY_BACKDROP: DecisionSnapshot['market'] = {
  vixPct: null,
  usdInrPct: null,
  crudePct: null,
  gapPct: null,
  advancersPct: null,
  headlineTone: 0,
};

function round(value: number | null, digits = 2): number | null {
  return value === null || !Number.isFinite(value) ? null : Number(value.toFixed(digits));
}

/** Net ₹ of a stored EXIT, from its prices and the charges recorded in its snapshot. */
export function storedNetPnlInr(
  row: { action: string; buyPrice: number | null; sellPrice: number | null },
  snapshot: DecisionSnapshot | null,
): number | null {
  if (row.action !== 'EXIT' || row.buyPrice === null || row.sellPrice === null || !snapshot?.fees) {
    return null;
  }
  return round((row.sellPrice - row.buyPrice) * snapshot.fees.lotSize - snapshot.fees.totalInr);
}

/** Exit rules compare against the bid (what a sell would get), falling back to the last trade. */
function exitCheckPrice(quote: MarketQuote | null, lastPrice: number | null): number | null {
  return quote?.bid && quote.bid > 0 ? quote.bid : lastPrice;
}

/** The chart-plan rejection of the strike closest to the money, e.g. for a `risk-too-wide` SKIP. */
function describePlanRejections(
  rejected: readonly CandidateRejection[],
  chain: readonly ChainQuote[],
  spot: number | null,
): string {
  const rows = new Map(chain.map((row) => [row.symbol, row] as const));
  const distance = (item: CandidateRejection) => {
    const strike = rows.get(item.symbol)?.strike;
    return strike === undefined || spot === null ? Infinity : Math.abs(strike - spot);
  };
  const nearest = rejected
    .filter((item) => item.code)
    .sort((left, right) => distance(left) - distance(right))[0];
  if (!nearest) {
    return '';
  }
  const row = rows.get(nearest.symbol);
  return `Closest to the current price, ${row ? describeContract(row) : nearest.symbol}: ${nearest.reason}.`;
}

function summarizeRejections(rejected: readonly CandidateRejection[]): string {
  if (rejected.length === 0) {
    return 'No option near the current price was available.';
  }
  const counts = new Map<string, number>();
  for (const rejection of rejected) {
    counts.set(rejection.reason, (counts.get(rejection.reason) ?? 0) + 1);
  }
  const reasons = [...counts.entries()].map(([reason, count]) => `${reason} (${count})`);
  return `Checked ${rejected.length} options near the current price: ${reasons.join('; ')}.`;
}

/** The notes there are, one after another, for the SKIP text. */
function joinNotes(...notes: readonly (string | null)[]): string {
  return notes.filter((note) => note !== null).join(' ');
}

export type UniverseSuggestResult = {
  filePath: string;
  asOfIst: string;
  model: string;
  book: UniverseBook;
  newsItemCount: number;
  knowledgeFile: string | null;
  candidateSymbols: string[];
  includedSymbols: string[];
  unmappedSymbols: string[];
  sessionStartPayload: { instruments: SessionInstrument[] };
  suggestion: UniverseSuggestion;
};

export class LlmTradeAdvisorService {
  private readonly llm: LlmChatClient;
  private readonly news: LlmTradeAdvisorOptions['news'];
  private readonly kite: MarketDataBroker;
  private readonly logger: SessionLogger;
  private readonly now: () => Date;
  private readonly simulationId: string | undefined;
  private readonly runLock: DecisionRunLock | undefined;
  private readonly feed: LiveMarketFeed;
  private readonly params: StrategyParams;
  private readonly siren: LlmTradeAdvisorOptions['siren'];
  private running = false;
  private loopGeneration = 0;
  private cycleTimer: NodeJS.Timeout | undefined;
  private monitorTimer: NodeJS.Timeout | undefined;
  /** Serialises the decision cycle and the 15-second monitor. */
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  /**
   * The open trades, oldest first. While there is one the bot buys nothing. The rider is not held
   * back by a bot trade, and its second trade (`rider.secondTrade`) runs beside its first.
   */
  private openTrades: OpenTrade[] = [];
  private includedSymbols: string[] = [];
  private sessionStartPayload: { instruments: SessionInstrument[] } = { instruments: [] };
  private watchlistFile: string | null = null;
  private book: UniverseBook = 'equity';
  private algorithmsBySymbol: Record<string, GreeksIvAlgorithmId> = {};
  private optionContracts: OptionContractMeta[] = [];
  private lastQuotedPriceBySymbol: Record<string, number | null> = {};
  private decisionIndexes: IndexOptionName[] = [...INDEX_OPTION_NAMES];
  /** Today's rows for the daily limits: read from the DB once a day, then updated in memory. */
  private dayRows: { ymd: string; rows: DayRow[] } | null = null;
  /**
   * Today's trend day per index once flagged; it holds for the rest of the day. Read back from
   * today's stored decisions on the first cycle of a day, so a restart keeps it.
   */
  private trendDays: { ymd: string; byIndex: Partial<Record<string, TrendDay>> } | null = null;
  /**
   * The turns the rider and the bot wait for today (turnLevels.ts). Stored with every decision and
   * read back with today's rows, so a restart keeps them.
   */
  private waitingReversals: { rider: WaitingReversal | null; bot: WaitingReversal | null } = {
    rider: null,
    bot: null,
  };
  /** Analyst levels for zone reversals: given, or read from the file once a day. */
  private readonly givenAnalystLevels: AnalystLevels | undefined;
  private analystLevels: { ymd: string; levels: AnalystLevels } | null = null;

  public constructor(options: LlmTradeAdvisorOptions) {
    this.llm = options.llm;
    this.news = options.news;
    this.kite = options.kite;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.simulationId = options.simulationId;
    this.runLock = options.runLock;
    this.feed = new LiveMarketFeed({
      kite: options.kite,
      news: options.news,
      logger: options.logger,
    });
    this.params = options.params ?? this.paramsFromEnvironment();
    this.siren = options.siren;
    this.givenAnalystLevels = options.analystLevels;
  }

  /** `strategyParams` from the environment, with the VWAP rider on only where RIDER_* allow it. */
  private paramsFromEnvironment(): StrategyParams {
    const base = strategyParams({
      minHoldMinutes: config.llm.minHoldMinutes,
      targetNetPnlPct: config.llm.targetNetPnlPct,
    });
    const rider = riderSwitch(config.rider, config.tradingMode);
    if (rider.blocked) {
      this.logger.warn(
        { tradingMode: config.tradingMode },
        'VWAP rider stays off: RIDER_ENABLED is set, but live trading also needs RIDER_LIVE=true.',
      );
    } else if (rider.enabled) {
      this.logger.info({ tradingMode: config.tradingMode }, 'VWAP rider is on.');
    }
    return { ...base, rider: { ...base.rider, enabled: rider.enabled } };
  }

  public getIncludedSymbols(): readonly string[] {
    return this.includedSymbols;
  }

  public getWatchlistFile(): string | null {
    return this.watchlistFile;
  }

  public getSessionStartPayload(): { instruments: SessionInstrument[] } {
    return this.sessionStartPayload;
  }

  public getBook(): UniverseBook {
    return this.book;
  }

  /**
   * Incremental Kite dailies + NSE filings, local factor screen, LLM confirms 0–1 names.
   * Writes knowledge under universe/ and the pick under trades/. Does not place orders.
   */
  public async suggestUniverse(): Promise<UniverseSuggestResult> {
    this.book = 'equity';
    const catalogPath = path.resolve(config.llm.kiteInstrumentsPath);
    const catalog = loadKiteInstruments(catalogPath);
    const kiteTradingsymbols = getCatalogTradingsymbols(catalogPath);
    const asOfIst = formatIstTimestamp();
    const today = istYmd();
    const previous = await readLatestKnowledge();
    const window = computeFetchWindow(
      previous?.coverageTo ?? null,
      today,
      config.llm.newsLookbackDays,
      UNIVERSE_BAR_LOOKBACK_DAYS,
    );

    this.logger.info(
      {
        catalogCount: kiteTradingsymbols.length,
        coverageTo: previous?.coverageTo ?? null,
        skipRemote: window.skipRemote,
        newsFrom: window.newsFrom,
        newsTo: window.newsTo,
        barsFrom: window.barsFrom,
        barsTo: window.barsTo,
      },
      'Building universe knowledge from Kite dailies and NSE filings (Google RSS fallback).',
    );

    let news: Awaited<ReturnType<NewsService['fetchNewsForRange']>> = [];
    let bars: Record<string, DailyBar[]> = {};
    let knowledgeFile: string | null = null;
    let knowledge = previous;
    const tokens = Object.fromEntries(
      catalog.map((instrument) => [instrument.tradingsymbol, instrument.instrumentToken]),
    );

    if (!window.skipRemote) {
      news = await this.news.fetchNewsForRange(
        kiteTradingsymbols,
        ymdToUtcDate(window.newsFrom),
        ymdToUtcDate(window.newsTo),
        { requireSome: window.isSeed },
      );
      bars = await this.fetchDailyBars(catalog, window.barsFrom, window.barsTo);
      knowledge = mergeKnowledge({
        previous,
        asOfIst,
        today,
        book: 'equity',
        coverageFrom: window.isSeed ? window.newsFrom : (previous?.coverageFrom ?? window.newsFrom),
        fetchedFrom: window.newsFrom,
        fetchedTo: window.newsTo,
        catalogPath,
        news,
        bars,
        tokens,
      });
      knowledgeFile = await writeKnowledgeFile(knowledge);
    }

    if (!knowledge) {
      throw new Error('Universe knowledge is empty after selection; cannot rank candidates.');
    }

    const backfill = await this.backfillShortDailyBars(catalog, knowledge, today);
    if (Object.keys(backfill).length > 0) {
      knowledge = mergeKnowledge({
        previous: knowledge,
        asOfIst,
        today,
        book: 'equity',
        coverageFrom: knowledge.coverageFrom,
        fetchedFrom: addCalendarDays(today, -UNIVERSE_BAR_LOOKBACK_DAYS),
        fetchedTo: today,
        catalogPath,
        news: [],
        bars: backfill,
        tokens,
      });
      knowledgeFile = await writeKnowledgeFile(knowledge);
    }

    const newsItemCount = window.skipRemote
      ? Object.values(knowledge.symbols).reduce((sum, entry) => sum + entry.filings.length, 0)
      : news.reduce((sum, entry) => sum + entry.items.length, 0);

    const { candidates, preselected } = screenUniverse(knowledge.symbols);
    const candidateSymbols = candidates.map((candidate) => candidate.symbol);
    const passing = new Set(
      candidates.filter((candidate) => candidate.pass).map((candidate) => candidate.symbol),
    );
    const messages = buildUniverseMessages(
      asOfIst,
      candidates,
      preselected.map((candidate) => candidate.symbol),
    );
    const completion = await this.completeWithRetry(messages, 'universe');
    const parsed = clampWatchlistToTop(
      dropIncludesNotPassing(
        intersectWatchlistWithCatalog(
          universeSuggestionSchema.parse(completion.parsed),
          new Set(kiteTradingsymbols),
        ),
        passing,
      ),
      UNIVERSE_MAX_INCLUDES,
    );
    const includedCandidates = parsed.watchlist
      .filter((item) => item.include)
      .map((item) => candidates.find((candidate) => candidate.symbol === item.symbol))
      .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate));
    const diversified = diversifyByCorrelation(
      includedCandidates,
      knowledge.symbols,
      UNIVERSE_MAX_INCLUDES,
    );
    const diversifiedSymbols = new Set(diversified.map((candidate) => candidate.symbol));
    const cloneDropped = parsed.watchlist
      .filter((item) => item.include && !diversifiedSymbols.has(item.symbol))
      .map((item) => ({
        symbol: item.symbol,
        reason: 'Dropped as a 20d-return clone of a higher-ranked pick.',
      }));
    const suggestion = {
      ...parsed,
      watchlist: diversified.map((candidate, index) => {
        const row = parsed.watchlist.find((item) => item.symbol === candidate.symbol)!;
        return { ...row, include: true as const, rank: index + 1 };
      }),
      exclude: [...parsed.exclude, ...cloneDropped],
    };
    const includedSymbols = suggestion.watchlist
      .filter((item) => item.include)
      .map((item) => item.symbol);
    const { instruments, unmappedSymbols } = lookupSessionStartInstruments(
      includedSymbols,
      catalog,
    );

    const sessionStartPayload = { instruments };
    const filePath = await writeUniverseFile({
      generatedAt: new Date().toISOString(),
      asOfIst,
      model: this.llm.getModel(),
      book: 'equity',
      newsItemCount,
      suggestion,
      includedSymbols,
      sessionStartPayload,
      unmappedSymbols,
      knowledgeFile,
      candidateSymbols,
    });

    this.includedSymbols = instruments.map((instrument) => instrument.tradingsymbol);
    this.sessionStartPayload = sessionStartPayload;
    this.watchlistFile = filePath;
    this.algorithmsBySymbol = {};
    this.optionContracts = [];

    this.logger.info(
      {
        filePath,
        knowledgeFile,
        candidateSymbols,
        includedSymbols: this.includedSymbols,
        unmappedSymbols,
        excludedCount: suggestion.exclude.length,
        newsItemCount,
      },
      'Wrote universe knowledge and LLM pick JSON. No broker orders were sent.',
    );

    return {
      filePath,
      asOfIst,
      model: this.llm.getModel(),
      book: 'equity',
      newsItemCount,
      knowledgeFile,
      candidateSymbols,
      includedSymbols: this.includedSymbols,
      unmappedSymbols,
      sessionStartPayload,
      suggestion,
    };
  }

  public async suggestOptionsUniverse(): Promise<UniverseSuggestResult> {
    this.book = 'options';
    const underlyings = loadIndexUnderlyings();
    const catalogPath = path.resolve(config.llm.kiteIndexUnderlyingsPath);
    const asOfIst = formatIstTimestamp();
    const today = istYmd();
    const previous = await readLatestKnowledge(undefined, 'options');
    const window = computeFetchWindow(
      previous?.coverageTo ?? null,
      today,
      config.llm.newsLookbackDays,
      UNIVERSE_BAR_LOOKBACK_DAYS,
    );

    this.logger.info(
      {
        indexes: underlyings.map((row) => row.tradingsymbol),
        coverageTo: previous?.coverageTo ?? null,
        skipRemote: window.skipRemote,
      },
      'Building index-options universe from Kite NFO chain, index dailies, and Google RSS.',
    );

    let news: Awaited<ReturnType<NewsService['fetchIndexNews']>> = [];
    let bars: Record<string, DailyBar[]> = {};
    let knowledgeFile: string | null = null;
    let knowledge = previous;
    const tokens = Object.fromEntries(
      underlyings.map((row) => [row.tradingsymbol, row.instrumentToken]),
    );

    if (!window.skipRemote) {
      news = await this.news.fetchIndexNews(
        underlyings.map((row) => ({ symbol: row.tradingsymbol, query: row.googleQuery })),
        ymdToUtcDate(window.newsFrom),
        ymdToUtcDate(window.newsTo),
      );
      bars = await this.fetchDailyBars(
        underlyings.map((row) => ({
          tradingsymbol: row.tradingsymbol,
          exchange: row.exchange,
          instrumentToken: row.instrumentToken,
        })),
        window.barsFrom,
        window.barsTo,
      );
      knowledge = mergeKnowledge({
        previous,
        asOfIst,
        today,
        book: 'options',
        coverageFrom: window.isSeed ? window.newsFrom : (previous?.coverageFrom ?? window.newsFrom),
        fetchedFrom: window.newsFrom,
        fetchedTo: window.newsTo,
        catalogPath,
        news,
        bars,
        tokens,
      });
      knowledgeFile = await writeKnowledgeFile(knowledge);
    }

    if (!knowledge) {
      throw new Error('Index-options knowledge is empty after selection; cannot screen contracts.');
    }

    const backfill = await this.backfillShortDailyBars(
      underlyings.map((row) => ({
        tradingsymbol: row.tradingsymbol,
        exchange: row.exchange,
        instrumentToken: row.instrumentToken,
      })),
      knowledge,
      today,
    );
    if (Object.keys(backfill).length > 0) {
      knowledge = mergeKnowledge({
        previous: knowledge,
        asOfIst,
        today,
        book: 'options',
        coverageFrom: knowledge.coverageFrom,
        fetchedFrom: addCalendarDays(today, -UNIVERSE_BAR_LOOKBACK_DAYS),
        fetchedTo: today,
        catalogPath,
        news: [],
        bars: backfill,
        tokens,
      });
      knowledgeFile = await writeKnowledgeFile(knowledge);
    }

    const indexQuoteKeys = underlyings.map((row) => `${row.exchange}:${row.kiteQuoteSymbol}`);
    const indexQuotes = await this.kite.getQuotes(indexQuoteKeys);
    const spots: Partial<Record<IndexOptionName, number>> = {};
    for (const row of underlyings) {
      const quote =
        indexQuotes[`${row.exchange}:${row.kiteQuoteSymbol}`] ??
        indexQuotes[`${row.exchange}:${row.kiteQuoteSymbol}`.toUpperCase()] ??
        indexQuotes[row.kiteQuoteSymbol];
      const lastBar = knowledge.symbols[row.tradingsymbol]?.bars.at(-1)?.c;
      const spot = quote?.lastPrice && quote.lastPrice > 0 ? quote.lastPrice : lastBar;
      if (spot && spot > 0) {
        spots[row.tradingsymbol as IndexOptionName] = spot;
      }
    }

    const chain = await this.kite.getNfoIndexOptions({ spots, asOfYmd: today });
    const optionQuoteKeys = chain.map((contract) => `NFO:${contract.tradingsymbol}`);
    const rawOptionQuotes = await this.kite.getQuotes(optionQuoteKeys);
    const optionQuotes: Record<string, OptionQuote> = {};
    for (const [key, quote] of Object.entries(rawOptionQuotes)) {
      const symbol = (key.includes(':') ? key.slice(key.indexOf(':') + 1) : key).toUpperCase();
      optionQuotes[symbol] = { lastPrice: quote.lastPrice, volume: quote.volume, oi: quote.oi };
    }

    const newsByIndex: Record<string, (typeof news)[number]['items']> = {};
    for (const entry of news) {
      newsByIndex[entry.symbol] = entry.items;
    }
    if (window.skipRemote) {
      for (const name of Object.keys(knowledge.symbols)) {
        newsByIndex[name] = knowledge.symbols[name]?.filings ?? [];
      }
    }

    const biases = underlyings.map((row) =>
      indexOptionBias(
        row.tradingsymbol as IndexOptionName,
        knowledge.symbols[row.tradingsymbol]?.bars ?? [],
      ),
    );
    const indexFeatures = Object.fromEntries(
      underlyings.map((row) => [
        row.tradingsymbol,
        knowledge.symbols[row.tradingsymbol]?.features ?? {
          sma20: null,
          sma50: null,
          atrPct: null,
          rsNifty20: null,
          volVs20: null,
          distFrom20HighPct: null,
          ret20Pct: null,
          eventScore: 0,
          score: 0,
        },
      ]),
    );
    const steps = Object.fromEntries(
      underlyings.map((row) => [row.tradingsymbol, row.strikeStep]),
    ) as Partial<Record<IndexOptionName, number>>;
    const screened = screenIndexOptions({
      contracts: chain,
      quotes: optionQuotes,
      biases,
      spots,
      steps,
      newsByIndex,
      indexFeatures,
    });
    const passingRows = screened.filter((row) => row.pass);
    const preselected = pickOptionContracts(passingRows);
    this.logger.info(
      {
        spots,
        chainCount: chain.length,
        screenedCount: screened.length,
        passingCount: passingRows.length,
        biases: biases.map((bias) => ({
          index: bias.index,
          side: bias.side,
          reasons: bias.failReasons,
        })),
      },
      'Index-options local screen finished.',
    );
    const candidates = toUniverseCandidates(passingRows);
    const passing = new Set(passingRows.map((row) => row.symbol));
    const rowBySymbol = new Map(screened.map((row) => [row.symbol, row]));
    const indexDailyByName = Object.fromEntries(
      underlyings.map((row) => [
        row.tradingsymbol,
        knowledge.symbols[row.tradingsymbol]?.bars ?? [],
      ]),
    );
    const greeksBySymbol: Record<
      string,
      { delta: number | null; iv: number | null; ivHv: number | null }
    > = {};
    for (const row of passingRows) {
      const snapshot = computeOptionGreeks({
        premium: row.ltp,
        spot: spots[row.index] ?? null,
        strike: row.strike,
        expiryYmd: row.expiry,
        asOfYmd: today,
        side: row.side,
        indexDaily: indexDailyByName[row.index] ?? [],
      });
      greeksBySymbol[row.symbol] = { delta: snapshot.delta, iv: snapshot.iv, ivHv: snapshot.ivHv };
    }
    const messages = buildOptionsUniverseMessages(
      asOfIst,
      candidates,
      preselected.map((row) => row.symbol),
      greeksBySymbol,
    );
    const completion = await this.completeWithRetry(messages, 'universe');
    const allowedSymbols = new Set(passingRows.map((row) => row.symbol));
    const parsed = clampWatchlistToTop(
      dropIncludesNotPassing(
        intersectWatchlistWithCatalog(
          universeSuggestionSchema.parse(completion.parsed),
          allowedSymbols,
        ),
        passing,
      ),
      OPTIONS_MAX_INCLUDES,
    );
    const rankedIncludes = parsed.watchlist
      .filter((item) => item.include)
      .sort((left, right) => (left.rank ?? 99) - (right.rank ?? 99))
      .map((item) => item.symbol);
    const fromLlm = pickOptionContracts(
      rankedIncludes
        .map((symbol) => rowBySymbol.get(symbol))
        .filter((row): row is OptionScreenRow => Boolean(row)),
    );
    const keptRows = fromLlm.length > 0 ? fromLlm : preselected;
    const keptSymbols = keptRows.map((row) => row.symbol);
    const keptSet = new Set(keptSymbols);
    const suggestion = {
      ...parsed,
      watchlist: keptRows.map((row, index) => {
        const item = parsed.watchlist.find((entry) => entry.symbol === row.symbol);
        const ivHv = greeksBySymbol[row.symbol]?.ivHv ?? null;
        let algorithm = parseGreeksIvAlgorithm(item?.algorithm);
        if (ivHv !== null && ivHv > IV_HV_SKIP_THRESHOLD) {
          algorithm = 'greeks_iv_skip';
        }
        if (!item?.algorithm) {
          this.logger.info(
            { symbol: row.symbol, algorithm },
            'Options universe defaulted algorithm.',
          );
        }
        return {
          symbol: row.symbol,
          include: true as const,
          rank: index + 1,
          rationale: item?.rationale ?? 'Local index-options screen.',
          algorithm,
        };
      }),
      exclude: [
        ...parsed.exclude,
        ...parsed.watchlist
          .filter((item) => item.include && !keptSet.has(item.symbol))
          .map((item) => ({
            symbol: item.symbol,
            reason: 'Dropped by per-index cap or local screen.',
          })),
      ],
    };
    const instruments = toSessionInstruments(keptRows);
    const sessionStartPayload = { instruments };
    const algorithmsBySymbol: Record<string, GreeksIvAlgorithmId> = Object.fromEntries(
      suggestion.watchlist.map((item) => [item.symbol, item.algorithm]),
    );
    const optionContracts: OptionContractMeta[] = keptRows.map((row) => ({
      symbol: row.symbol,
      index: row.index,
      side: row.side,
      strike: row.strike,
      expiry: row.expiry,
      algorithm: algorithmsBySymbol[row.symbol] ?? DEFAULT_GREEKS_IV_ALGORITHM,
    }));
    const newsItemCount = window.skipRemote
      ? Object.values(knowledge.symbols).reduce((sum, entry) => sum + entry.filings.length, 0)
      : news.reduce((sum, entry) => sum + entry.items.length, 0);
    const candidateSymbols = candidates.map((candidate) => candidate.symbol);
    const unmappedSymbols: string[] = [];
    const filePath = await writeUniverseFile({
      generatedAt: new Date().toISOString(),
      asOfIst,
      model: this.llm.getModel(),
      book: 'options',
      newsItemCount,
      suggestion,
      includedSymbols: keptSymbols,
      sessionStartPayload,
      unmappedSymbols,
      knowledgeFile,
      candidateSymbols,
      algorithmsBySymbol,
      optionContracts,
    });

    this.includedSymbols = instruments.map((instrument) => instrument.tradingsymbol);
    this.sessionStartPayload = sessionStartPayload;
    this.watchlistFile = filePath;
    this.algorithmsBySymbol = algorithmsBySymbol;
    this.optionContracts = optionContracts;

    this.logger.info(
      {
        filePath,
        knowledgeFile,
        candidateSymbols,
        includedSymbols: this.includedSymbols,
        newsItemCount,
      },
      'Wrote index-options universe JSON. No broker orders were sent.',
    );

    return {
      filePath,
      asOfIst,
      model: this.llm.getModel(),
      book: 'options',
      newsItemCount,
      knowledgeFile,
      candidateSymbols,
      includedSymbols: this.includedSymbols,
      unmappedSymbols,
      sessionStartPayload,
      suggestion,
    };
  }

  public isDecisionLoopRunning(): boolean {
    return this.running;
  }

  public getDecisionLoopStatus() {
    return {
      running: this.isDecisionLoopRunning(),
      decisionIntervalMinutes: config.llm.decisionIntervalMinutes,
      currentIntervalMinutes: this.cycleIntervalMinutes(),
      includedSymbols: [...this.includedSymbols],
      instruments: this.sessionStartPayload.instruments.map((instrument) => ({
        ...instrument,
        currentPrice: this.lastQuotedPriceBySymbol[instrument.tradingsymbol] ?? null,
        algorithm: this.algorithmsBySymbol[instrument.tradingsymbol] ?? null,
      })),
      watchlistFile: this.watchlistFile,
      book: this.book,
      tuuid: this.openTrades[0]?.tuuid ?? null,
    };
  }

  /**
   * Rules decide BUY/HOLD/EXIT/SKIP every cycle (aligned to the clock) and a BUY takes the
   * top-ranked strike; no AI model is asked. A flat book cycles every
   * LLM_DECISION_INTERVAL_MINUTES; an open position is fully reviewed every
   * `openPositionCycleMinutes` and its stop-loss order is checked every 15 seconds. Store-only.
   */
  public async startDecisionLoop(
    indexes?: readonly IndexOptionName[],
  ): Promise<ReturnType<LlmTradeAdvisorService['getDecisionLoopStatus']>> {
    if (this.running) {
      throw Object.assign(new Error('The LLM decision loop is already running.'), {
        statusCode: 400,
      });
    }

    this.runLock?.acquire('live');
    this.book = 'options';
    this.decisionIndexes = indexes && indexes.length > 0 ? [...indexes] : [...INDEX_OPTION_NAMES];
    this.includedSymbols = [];
    this.sessionStartPayload = { instruments: [] };
    this.dayRows = null;
    this.trendDays = null;
    this.waitingReversals = { rider: null, bot: null };
    this.running = true;
    this.loopGeneration += 1;
    const generation = this.loopGeneration;
    try {
      await this.runExclusive(() => this.restoreOpenTrades());
      await this.runExclusive(() => this.runDecisionCycle());
    } catch (error: unknown) {
      this.stop();
      throw error;
    }

    this.scheduleNextCycle(generation);
    this.monitorTimer = setInterval(() => {
      void this.monitorTick();
    }, MONITOR_INTERVAL_MS);
    this.monitorTimer.unref?.();

    this.logger.info(
      {
        intervalMinutes: config.llm.decisionIntervalMinutes,
        openPositionIntervalMinutes: this.params.openPositionCycleMinutes,
        indexes: this.decisionIndexes,
        openSymbols: this.openTrades.map((trade) => trade.symbol),
        paramsVersion: paramsVersion(this.params),
      },
      'Started rules-based options decision loop (top-ranked strike, no AI model). Store-only.',
    );
    return this.getDecisionLoopStatus();
  }

  public stop(): ReturnType<LlmTradeAdvisorService['getDecisionLoopStatus']> {
    this.running = false;
    this.runLock?.release('live');
    if (this.cycleTimer) {
      clearTimeout(this.cycleTimer);
      this.cycleTimer = undefined;
    }
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = undefined;
    }
    return this.getDecisionLoopStatus();
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    this.queued += 1;
    const run = this.queue.then(task).finally(() => {
      this.queued -= 1;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** `openPositionCycleMinutes` while a trade is open; otherwise the .env interval. */
  private cycleIntervalMinutes(): number {
    return this.openTrades.length > 0
      ? this.params.openPositionCycleMinutes
      : config.llm.decisionIntervalMinutes;
  }

  /** `generation` stops a cycle from a stopped-and-restarted loop scheduling a second timer. */
  private scheduleNextCycle(generation: number): void {
    if (!this.running || generation !== this.loopGeneration) {
      return;
    }
    const delay = msUntilNextCycle(new Date(), this.cycleIntervalMinutes());
    const slot = new Date(Date.now() + delay);
    this.cycleTimer = setTimeout(() => {
      void this.runExclusive(() => this.runScheduledCycle(slot))
        .catch((error: unknown) => {
          this.logger.error({ err: error }, 'Decision cycle failed.');
        })
        .finally(() => this.scheduleNextCycle(generation));
    }, delay);
    this.cycleTimer.unref?.();
  }

  /**
   * A flat book keeps the .env cadence: a slot booked while a trade was open, which the monitor
   * has sold since, stores nothing unless it falls on the .env interval.
   */
  private async runScheduledCycle(slot: Date): Promise<number> {
    if (
      this.openTrades.length === 0 &&
      istClock(slot).minute % config.llm.decisionIntervalMinutes !== 0
    ) {
      return 0;
    }
    return this.runDecisionCycle();
  }

  /**
   * Replays one day on the simulator's virtual clock with the live cadence: a cycle on every
   * slot (the .env interval while flat, `openPositionCycleMinutes` while a trade is open) and
   * the 15-second stop-loss order check in between, sooner when a triggered order waits to be
   * re-priced. `advanceTo` moves the clock that `now` reads. Store-only.
   */
  public async replayDay(input: {
    indexes: readonly IndexOptionName[];
    end: Date;
    advanceTo: (at: Date) => void;
  }): Promise<void> {
    this.book = 'options';
    this.decisionIndexes = input.indexes.length > 0 ? [...input.indexes] : [...INDEX_OPTION_NAMES];
    this.dayRows = null;
    this.trendDays = null;
    this.waitingReversals = { rider: null, bot: null };
    await this.restoreOpenTrades();
    await this.runDecisionCycle();
    const nextSlot = () => {
      const now = this.now();
      return new Date(now.getTime() + msUntilNextCycle(now, this.cycleIntervalMinutes()));
    };
    let slot = nextSlot();
    let monitorAt = this.now().getTime() + MONITOR_INTERVAL_MS;
    while (slot <= input.end) {
      if (this.openTrades.length > 0 && monitorAt < slot.getTime()) {
        input.advanceTo(new Date(monitorAt));
        await this.checkOpenTradesNow('monitor');
      } else {
        input.advanceTo(slot);
        await this.runScheduledCycle(slot);
        slot = nextSlot();
      }
      // The monitor keeps its 15-second rhythm; while flat its ticks do nothing.
      while (monitorAt <= this.now().getTime()) {
        monitorAt += MONITOR_INTERVAL_MS;
      }
      for (const trade of this.openTrades) {
        const repriceAt = this.stopRepriceAt(trade);
        if (repriceAt !== null && repriceAt > this.now().getTime()) {
          monitorAt = Math.min(monitorAt, repriceAt);
        }
      }
    }
  }

  /** When a trade's triggered, unfilled stop-loss order is due to be re-priced to the bid; else null. */
  private stopRepriceAt({ stopTriggeredAt }: OpenTrade): number | null {
    return stopTriggeredAt
      ? stopTriggeredAt.getTime() + this.params.stopRepriceSeconds * 1_000
      : null;
  }

  /**
   * Runs `check` for each open trade. A failure in one does not leave the other unchecked: its
   * error is thrown once all are done.
   */
  private async forEachOpenTrade(check: (trade: OpenTrade) => Promise<void>): Promise<void> {
    const errors: unknown[] = [];
    for (const trade of [...this.openTrades]) {
      try {
        await check(trade);
      } catch (error: unknown) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  private async monitorTick(): Promise<void> {
    if (!this.running || this.openTrades.length === 0 || this.queued > 0) {
      return;
    }
    try {
      await this.runExclusive(() => this.checkOpenTradesNow('monitor'));
    } catch (error: unknown) {
      this.logger.error({ err: error }, 'Position monitor check failed.');
    }
  }

  /** One decision cycle. Returns the number of rows stored (0 when nothing to decide). */
  public async runDecisionCycle(): Promise<number> {
    const now = this.now();
    const clock = istClock(now);
    const open = [...this.openTrades];
    const flat = open.length === 0;
    const outsideDecisionHours =
      !clock.isWeekday ||
      clock.minute < this.params.entryStartMinute ||
      clock.minute > this.params.squareOffMinute;
    if (flat && outsideDecisionHours) {
      return 0;
    }

    // An open trade is reviewed on its own index, HOLD or EXIT. The rider buys beside bot trades,
    // so until it has a trade open its indexes are read as well.
    const riderOpen = open.some(isRiderTrade);
    const riderMayBuy = this.params.rider.enabled && !riderOpen;
    const indexes = [
      ...new Set([
        ...(flat || riderMayBuy ? this.decisionIndexes : []),
        ...open.map((trade) => trade.index),
      ]),
    ];
    const view = await this.feed.load(indexes, now, {
      extraSymbols: open.map((trade) => trade.symbol),
      newsLookbackMinutes: this.params.newsLookbackMinutes,
      minTradingDaysToExpiry: this.params.minTradingDaysToExpiry,
    });
    if (flat && !view.isTradingDay) {
      this.logger.info(
        { dataGaps: view.dataGaps },
        'No market data for today yet; nothing stored.',
      );
      return 0;
    }
    const trendDays = await this.heldTrendDays(now);
    const readings = view.indexes.map((data) =>
      readIndex(data, view.backdrop, this.params, now, trendDays[data.index] ?? null),
    );
    for (const reading of readings) {
      if (reading.trendDay) {
        trendDays[reading.index] = reading.trendDay;
      }
    }
    if (flat) {
      return this.lookForEntry(view, readings, now);
    }
    let stored = 0;
    await this.forEachOpenTrade(async (trade) => {
      stored += await this.reviewOpenPosition(trade, view, readings, now);
    });
    // When the rider does not buy only the log says why: a SKIP row would mean that no trade is open.
    const bought = riderOpen
      ? await this.lookForSecondRiderTrade(view, readings, now)
      : await this.lookForRiderTrade(view, readings, now);
    return stored + (typeof bought === 'number' ? bought : 0);
  }

  private async lookForEntry(
    view: MarketView,
    readings: IndexReading[],
    now: Date,
  ): Promise<number> {
    const riderNote = await this.lookForRiderTrade(view, readings, now);
    if (typeof riderNote === 'number') {
      return riderNote;
    }
    const day = summarizeDay(await this.todayRows(now), now);
    const entry = decideEntry({ now, readings, day, vixPct: view.backdrop.vixPct }, this.params);
    const waiting = this.waitingReversals.bot;
    await this.noteBotReversal(view, now);
    if (entry.action === 'SKIP') {
      // A flat 15-minute trend gives the bot no side; a zone reversal may still trade.
      const zoneNote = entry.reading
        ? await this.lookForZoneEntry(view, readings, now, entry.reading, entry.blockedBy)
        : null;
      if (typeof zoneNote === 'number') {
        return zoneNote;
      }
      const reversal = await this.lookForBotReversal(waiting, view, readings, now, entry.blockedBy);
      if (reversal !== null) {
        return reversal;
      }
      const detail = joinNotes(riderNote, zoneNote);
      return this.storeSkip({
        view,
        readings,
        now,
        blockedBy: entry.blockedBy,
        leaning: entry.leaning,
        reading: entry.reading,
        ...(detail ? { detail } : {}),
      });
    }

    const data = view.indexes.find((item) => item.index === entry.index);
    const chart = entry.reading.chart;
    const chartPlan = chart?.plans[entry.side];
    const { candidates, rejected } =
      data && data.spot !== null
        ? buildCandidates(
            {
              chain: data.chain,
              index: entry.index,
              side: entry.side,
              spot: data.spot,
              step: data.step,
              todayYmd: view.todayYmd,
              indexDaily: view.indexDaily[entry.index] ?? [],
              ...(chart && chartPlan
                ? {
                    plan: {
                      stopSpot: chartPlan.stopSpot,
                      targetSpot: chartPlan.targetSpot,
                      riskPoints: chartPlan.riskPoints,
                      rewardPoints: chartPlan.rewardPoints,
                      atr: chart.atr,
                    },
                  }
                : {}),
            },
            this.params,
          )
        : { candidates: [], rejected: [] };
    if (candidates.length === 0) {
      // Liquid contracts that failed the ₹ profit-lock room or the loss limit name that gate.
      const planGates = [...new Set(rejected.flatMap((item) => (item.code ? [item.code] : [])))];
      return this.storeSkip({
        view,
        readings,
        now,
        blockedBy: planGates.length > 0 ? planGates : ['no-liquid-contract'],
        leaning: { index: entry.index, side: entry.side, score: entry.score },
        reading: entry.reading,
        detail: joinNotes(
          riderNote,
          planGates.length > 0
            ? describePlanRejections(rejected, data?.chain ?? [], data?.spot ?? null)
            : summarizeRejections(rejected),
        ),
      });
    }

    // Candidates are ranked best first: the top one is priced nearest `botTargetPremium` (₹300),
    // or with that off the strike closest to `targetDelta`.
    return this.storeBuy({ view, readings, now, reading: entry.reading, candidates });
  }

  /**
   * After the bot's own entry skipped: a zone reversal (zoneReversal.ts) while the 15-minute trend
   * is flat. Returns the rows stored for its BUY, or what the zone check saw (null when it did not
   * look) for the SKIP text.
   */
  private async lookForZoneEntry(
    view: MarketView,
    readings: IndexReading[],
    now: Date,
    reading: IndexReading,
    botBlockedBy: readonly GateId[],
  ): Promise<number | string | null> {
    const data = view.indexes.find((item) => item.index === reading.index);
    if (!data || this.params.zoneReversal === null) {
      return null;
    }
    const zone = decideZoneEntry(
      {
        reading,
        botBlockedBy,
        spot: data.spot,
        chain: data.chain,
        week: this.weekLevels(view.todayYmd),
      },
      this.params,
    );
    if (zone.action === 'SKIP') {
      return describeZoneSkip(zone, reading.index);
    }
    const candidates = this.reversalCandidates(view, reading, zone.side);
    if (candidates.length === 0) {
      return `Zone check: ${reading.index} is at a ${zone.zone.kind} zone and turned, but no option passed the checks.`;
    }
    return this.storeBuy({
      view,
      readings,
      now,
      reading,
      candidates,
      zone: { zone: zone.zone, pattern: zone.pattern },
    });
  }

  /** The options a zone or level reversal of the bot may buy, best first, with the chart's plan. */
  private reversalCandidates(
    view: MarketView,
    reading: IndexReading,
    side: OptionSide,
  ): ContractCandidate[] {
    const data = view.indexes.find((item) => item.index === reading.index);
    if (!data || data.spot === null) {
      return [];
    }
    const chart = reading.chart;
    const chartPlan = chart?.plans[side];
    return buildCandidates(
      {
        chain: data.chain,
        index: reading.index,
        side,
        spot: data.spot,
        step: data.step,
        todayYmd: view.todayYmd,
        indexDaily: view.indexDaily[reading.index] ?? [],
        ...(chart && chartPlan
          ? {
              plan: {
                stopSpot: chartPlan.stopSpot,
                targetSpot: chartPlan.targetSpot,
                riskPoints: chartPlan.riskPoints,
                rewardPoints: chartPlan.rewardPoints,
                atr: chart.atr,
              },
            }
          : {}),
      },
      this.params,
    ).candidates;
  }

  /** The levels where NIFTY turned this month; none when its price history cannot be read. */
  private async turnLevels(now: Date): Promise<TurnLevel[]> {
    const bars = await this.feed.monthMinuteBars('NIFTY', now);
    return findTurnLevels(bars, istClock(now).ymd, this.params.turnLevels);
  }

  /**
   * Notes for the bot when NIFTY stands where it turned before this month, down or up. The newest
   * such place counts; after the bot's last entry time there is nothing left to wait for.
   */
  private async noteBotReversal(view: MarketView, now: Date): Promise<void> {
    const { minute } = istClock(now);
    const spot = view.spots.NIFTY;
    if (!this.params.botReversals || spot === undefined || minute > this.params.lastEntryMinute) {
      return;
    }
    const levels = await this.turnLevels(now);
    const down = turnAgainst(levels, 'CE', spot, minute, this.params.turnLevels);
    const up = turnAgainst(levels, 'PE', spot, minute, this.params.turnLevels);
    // Where it turned both ways there is no side to wait for.
    if (!down !== !up) {
      this.waitingReversals.bot = down ?? up;
    }
  }

  /**
   * After the bot's own entry and the zone rule skipped: buys the turn an earlier check waited for
   * (`waiting`) once NIFTY has made it, within the bot's hours and limits. Returns the rows stored,
   * or null when it does not buy.
   */
  private async lookForBotReversal(
    waiting: WaitingReversal | null,
    view: MarketView,
    readings: IndexReading[],
    now: Date,
    botBlockedBy: readonly GateId[],
  ): Promise<number | null> {
    const reading = readings.find((item) => item.index === 'NIFTY');
    const spot = view.spots.NIFTY;
    if (
      !this.params.botReversals ||
      waiting === null ||
      !reading?.chart ||
      spot === undefined ||
      botBlockedBy.some((gate) => REVERSAL_GATES.includes(gate)) ||
      !reversalDue(waiting, spot, istClock(now).minute, this.params.turnLevels)
    ) {
      return null;
    }
    const candidates = this.reversalCandidates(view, reading, waiting.side);
    if (candidates.length === 0) {
      return null;
    }
    this.waitingReversals.bot = null;
    return this.storeBuy({ view, readings, now, reading, candidates, reversal: waiting });
  }

  /** This week's analyst levels; a missing or broken file means open-interest zones only. */
  private weekLevels(ymd: string): WeekLevels | null {
    if (this.analystLevels?.ymd !== ymd) {
      let levels: AnalystLevels = this.givenAnalystLevels ?? {};
      if (!this.givenAnalystLevels) {
        try {
          levels = readAnalystLevels(config.llm.analystLevelsPath);
        } catch (error) {
          this.logger.warn(
            { path: config.llm.analystLevelsPath, error: String(error) },
            'Analyst levels could not be read; zone reversals use open-interest zones only.',
          );
        }
      }
      this.analystLevels = { ymd, levels };
    }
    return this.analystLevels.levels[weekMonday(ymd)] ?? null;
  }

  /**
   * No rider trade open, whether the bot has one or not: the VWAP rider (vwapRider.ts) looks for its
   * trade at the check time, then for the reversal it waits for. Returns the rows stored for its
   * BUY; when it does not buy, a string says why for the SKIP text (only when a turn level or the
   * big stocks stopped it, else null).
   */
  private async lookForRiderTrade(
    view: MarketView,
    readings: IndexReading[],
    now: Date,
  ): Promise<number | string | null> {
    // An open bot trade from before a restart may be in an index the loop was not started for.
    const own = readings.filter((reading) => this.decisionIndexes.includes(reading.index));
    const decision = decideRiderEntry(
      {
        now,
        readings: own,
        riderTradeOpen: this.openTrades.some(isRiderTrade),
        riderTradesToday: riderTradesToday(await this.todayRows(now), now),
      },
      this.params,
    );
    return (
      (await this.buyForRider(decision, view, own, now)) ??
      (await this.lookForRiderReversal(view, own, now))
    );
  }

  /**
   * After a rider trade was held back where NIFTY had turned before (`buyForRider`): once NIFTY has
   * turned there again, the rider buys that side instead. One try for each trade held back, so the
   * rider still makes two trades a day at most. Returns the rows stored, or null.
   */
  private async lookForRiderReversal(
    view: MarketView,
    readings: IndexReading[],
    now: Date,
  ): Promise<number | string | null> {
    const { rider, turnLevels } = this.params;
    const waiting = this.waitingReversals.rider;
    const reading = readings.find((item) => item.index === 'NIFTY');
    const spot = view.spots.NIFTY;
    if (
      !rider.enabled ||
      !rider.blockAtTurnLevels ||
      waiting === null ||
      !reading ||
      spot === undefined ||
      !reversalDue(waiting, spot, istClock(now).minute, turnLevels)
    ) {
      return null;
    }
    this.waitingReversals.rider = null;
    return this.buyForRider(
      { action: 'BUY', index: 'NIFTY', side: waiting.side, reading },
      view,
      readings,
      now,
      undefined,
      waiting,
    );
  }

  /**
   * After the open trades were reviewed: the rider's second trade (`rider.secondTrade`), bought at
   * its check time beside the first one if that is still open. Returns the rows stored, or why it
   * did not buy.
   */
  private async lookForSecondRiderTrade(
    view: MarketView,
    readings: IndexReading[],
    now: Date,
  ): Promise<number | string | null> {
    const decision = decideSecondRiderEntry(
      {
        now,
        readings,
        // A trade whose stop-loss order has triggered is as good as sold.
        openTrades: this.openTrades.filter((trade) => trade.stopTriggeredAt === null),
        riderTradesToday: riderTradesToday(await this.todayRows(now), now),
      },
      this.params,
    );
    const firstTrade = this.openTrades.find(isRiderTrade);
    return this.buyForRider(decision, view, readings, now, firstTrade);
  }

  /**
   * Buys what the rider decided. `firstTrade`: its first trade of the day, still open, when this is
   * the second. `reversal`: the turn it waited for, when this trade is bought on it; the turn
   * levels and the big stocks are then not checked. Returns the rows stored; when it does not buy,
   * a string says why for the SKIP text (only when a turn level or the big stocks stopped it, else
   * null).
   */
  private async buyForRider(
    decision: RiderEntryDecision,
    view: MarketView,
    readings: IndexReading[],
    now: Date,
    firstTrade?: OpenTrade,
    reversal?: WaitingReversal,
  ): Promise<number | string | null> {
    const noTrade = `VWAP rider: no ${firstTrade ? 'second ' : ''}trade.`;
    if (decision.action === 'SKIP') {
      if (decision.reason !== 'rider-off' && decision.reason !== 'not-check-time') {
        this.logger.info({ reason: decision.reason }, noTrade);
      }
      return null;
    }
    const params = firstTrade || reversal?.second ? secondTradeParams(this.params) : this.params;
    const data = view.indexes.find((item) => item.index === decision.index);
    const turn = reversal ? null : await this.riderTurnAgainst(decision, view, now);
    if (turn !== null) {
      this.waitingReversals.rider = firstTrade ? { ...turn, second: true } : turn;
      this.logger.info(
        { reason: 'turn-level', index: decision.index, side: decision.side, turns: turn.turns },
        noTrade,
      );
      return describeTurnLevelSkip(turn, this.params);
    }
    const reading = readings.find((item) => item.index === decision.index);
    const { candidates, rejected } =
      data && data.spot !== null
        ? buildCandidates(
            {
              chain: data.chain,
              index: decision.index,
              side: decision.side,
              spot: data.spot,
              step: data.step,
              todayYmd: view.todayYmd,
              indexDaily: view.indexDaily[decision.index] ?? [],
              rankBy: 'premium',
            },
            params,
          )
        : { candidates: [], rejected: [] };
    if (!reading || candidates.length === 0) {
      this.logger.info(
        { index: decision.index, side: decision.side, rejected: summarizeRejections(rejected) },
        firstTrade
          ? 'VWAP rider: no contract passed the checks for a second trade.'
          : 'VWAP rider: no contract passed the checks; the bot looks for its own entry.',
      );
      return null;
    }
    const bigStocksPct = reversal
      ? null
      : await this.loadBigStocksPct(decision.index, decision.side, now, params.rider.checkMinute);
    if (bigStocksPct !== null && bigStocksAgainst(bigStocksPct, this.params)) {
      this.logger.info(
        { reason: 'big-stocks-against', index: decision.index, side: decision.side, bigStocksPct },
        noTrade,
      );
      return describeBigStocksSkip(decision.side, bigStocksPct, this.params);
    }
    const strongDayReasons = riderStrongDayReasons(
      {
        vixPct: view.backdrop.vixPct,
        gapPct: view.backdrop.gapPct,
        side: decision.side,
        score: reading.score,
      },
      this.params,
    );
    const riderStrongDay = strongDayReasons.length > 0;
    return this.storeBuy({
      view,
      readings,
      now,
      reading,
      candidates,
      setup: 'vwap-rider',
      riderStrongDay,
      strongDayReasons,
      bigStocksPct,
      ...(firstTrade ? { firstTrade } : {}),
      ...(reversal ? { reversal } : {}),
    });
  }

  /** Set when NIFTY stands where it already turned against the rider's trade this month, else null. */
  private async riderTurnAgainst(
    decision: { index: IndexOptionName; side: OptionSide },
    view: MarketView,
    now: Date,
  ): Promise<WaitingReversal | null> {
    const spot = view.spots.NIFTY;
    if (!this.params.rider.blockAtTurnLevels || decision.index !== 'NIFTY' || spot === undefined) {
      return null;
    }
    const levels = await this.turnLevels(now);
    return turnAgainst(levels, decision.side, spot, istClock(now).minute, this.params.turnLevels);
  }

  /**
   * How much of NIFTY's biggest stocks moved the rider's way by its check time (`bigStocksShare`);
   * null when the rule is off or too few could be read, and the rider then trades without it.
   */
  private async loadBigStocksPct(
    index: IndexOptionName,
    side: OptionSide,
    now: Date,
    checkMinute: number,
  ): Promise<number | null> {
    const { bigStocks: rule } = this.params.rider;
    // The weights are NIFTY's, so they say nothing about another index.
    if (rule === null || index !== 'NIFTY') {
      return null;
    }
    const moves = await this.feed.stockMoves(
      Object.keys(rule.weights),
      istTimeOnDay(now, rule.sinceMinute),
      istTimeOnDay(now, checkMinute),
      rule.minStocks,
    );
    const share = bigStocksShare(side, moves, this.params);
    if (share === null) {
      this.logger.warn(
        { read: Object.keys(moves).length, needed: rule.minStocks },
        'VWAP rider: too few of the biggest stocks could be read; trading without that check.',
      );
    }
    return share;
  }

  /** Today's trend days by index, read back with today's rows on the first call of a day. */
  private async heldTrendDays(now: Date): Promise<Partial<Record<string, TrendDay>>> {
    await this.todayRows(now);
    return this.trendDays!.byIndex;
  }

  /** Today's rows for the daily limits, trend days and waiting reversals, read once a day. */
  private async todayRows(now: Date): Promise<DayRow[]> {
    const ymd = istClock(now).ymd;
    if (this.dayRows?.ymd !== ymd || this.trendDays?.ymd !== ymd) {
      const stored = await findDecisionsSince(istDayStart(now), this.simulationId);
      const trendDays: Partial<Record<string, TrendDay>> = {};
      this.waitingReversals = { rider: null, bot: null };
      this.dayRows = {
        ymd,
        rows: stored.map((row) => {
          const snapshot = parseDecisionSnapshot(row.marketSnapshot);
          // The newest row knows which turns were still waited for.
          this.waitingReversals = snapshot?.waitingReversals ?? { rider: null, bot: null };
          for (const reading of snapshot?.readings ?? []) {
            if (reading.trendDay && !trendDays[reading.index]) {
              trendDays[reading.index] = reading.trendDay;
            }
          }
          return {
            ...row,
            trigger: snapshot?.trigger ?? null,
            setup: snapshot?.position?.setup ?? snapshot?.entry?.setup ?? 'bot',
            netPnlInr: storedNetPnlInr(row, snapshot),
          };
        }),
      };
      this.trendDays = { ymd, byIndex: trendDays };
    }
    return this.dayRows.rows;
  }

  /** Stores rows; a simulation's rows are flagged under its run id. */
  private persist(input: DecisionRowInput): Promise<number> {
    return persistDecisions(
      this.simulationId ? { ...input, simulationId: this.simulationId } : input,
    );
  }

  /**
   * One log line per stored decision; a simulation's lines carry its run id. The terminal shows only
   * the `terminal` part (terminalLog.ts).
   */
  private logDecision(
    action: TerminalDecision['action'],
    now: Date,
    {
      trade,
      skipped,
      ...details
    }: Record<string, unknown> & { trade?: LoggedTrade; skipped?: SkippedBuy },
  ): void {
    this.logger.info(
      {
        action,
        at: formatIstWallClock(now),
        ...(this.simulationId ? { simulationId: this.simulationId } : {}),
        ...details,
        terminal: { ...this.terminalDecision(action, now, trade), ...(skipped ? { skipped } : {}) },
      },
      `Stored rules-based ${action} without executing.`,
    );
  }

  private terminalDecision(
    action: TerminalDecision['action'],
    now: Date,
    trade: LoggedTrade | undefined,
  ): TerminalDecision {
    const replay = this.simulationId !== undefined;
    if (!trade) {
      const none = { option: null, price: null, stopLoss: null, updatedStopLoss: null };
      return { action, trader: null, ...none, profitInr: null, replay };
    }
    const { position, price, profitInr } = trade;
    // The stop-loss of the buy, before a profit lock or the option wall moved it up.
    const atBuy = { ...position, peakPrice: position.entryPrice, wallStop: 0 };
    const stopLoss = stopTriggerPrice(atBuy, this.params);
    const stopNow = stopTriggerPrice(position, this.params, now);
    return {
      action,
      trader: isRiderTrade(position) ? 'Rider' : 'Bot',
      option: optionName(position),
      price,
      stopLoss,
      updatedStopLoss: stopNow > stopLoss ? stopNow : null,
      profitInr,
      replay,
    };
  }

  /** Keeps the in-memory day rows in step with a stored BUY or EXIT. */
  private recordDayRow(row: DayRow): void {
    if (this.dayRows?.ymd === istClock(row.decidedAt).ymd) {
      this.dayRows.rows.push(row);
    }
  }

  private async reviewOpenPosition(
    position: OpenTrade,
    view: MarketView,
    readings: IndexReading[],
    now: Date,
  ): Promise<number> {
    const quote = view.extraQuotes[position.symbol] ?? null;
    // The stop-loss order first: once it has triggered there is nothing else to review.
    const sold = await this.checkStopOrderNow({
      position,
      quote,
      now,
      trigger: 'cycle',
      spots: view.spots,
      view,
      readings,
    });
    if (sold !== null) {
      return sold;
    }
    if (this.atAnalystLevel(position, view.spots[position.index])) {
      return this.storeExit({
        position,
        quote,
        reason: 'analyst-level',
        now,
        trigger: 'cycle',
        spots: view.spots,
        view,
        readings,
      });
    }
    const reading = readings.find((item) => item.index === position.index) ?? null;
    const lastWall = position.wallTarget ?? null;
    this.updateOptionWall(position, view, reading);
    const atWall = this.atOptionWall(position, view.spots[position.index]);
    const stopBefore = stopTriggerPrice(position, this.params, now);
    const price = this.trackPrice(position, quote);
    if (atWall) {
      this.raiseWallStop(position, price);
    }
    if (stopTriggerPrice(position, this.params, now) > stopBefore) {
      // A raised stop counts for prices from now on, as at the buy. Everything up to now was
      // checked against the old stop above; the candle still forming may show a low from before.
      position.stopCheckedFrom = now;
    }
    if (!isRiderTrade(position)) {
      this.trailStop(position, reading);
    }
    const check = this.exitCheck({
      now,
      position,
      quote,
      price,
      spot: view.spots[position.index] ?? null,
      reading,
    });
    if (check.action === 'EXIT') {
      return this.storeExit({
        position,
        quote,
        reason: check.reason,
        now,
        trigger: 'cycle',
        spots: view.spots,
        view,
        readings,
      });
    }
    const netPnlInr = this.netPnlInr(position, price);
    const rationale = isRiderTrade(position)
      ? describeRiderHold({
          position,
          price,
          netPnlInr,
          reading,
          params: this.params,
          now,
          lastWall,
          atWall,
        })
      : describeHold({ position, price, netPnlInr, reading, params: this.params });
    const stored = await this.persist({
      asOf: now,
      batch: { decisions: [{ symbol: position.symbol, action: 'HOLD', rationale }] },
      lastPriceBySymbol: { [position.symbol]: price },
      priorBuyPriceBySymbol: { [position.symbol]: position.entryPrice.toFixed(4) },
      tokenBySymbol: { [position.symbol]: position.token },
      tuuidBySymbol: { [position.symbol]: position.tuuid },
      marketSnapshotBySymbol: {
        [position.symbol]: this.snapshot({
          now,
          trigger: 'cycle',
          spots: view.spots,
          view,
          readings,
          blockedBy: [],
          leaning: null,
          position: this.positionSnapshot(position, now, price),
        }),
      },
    });
    this.applyDecisionState('HOLD');
    this.logDecision('HOLD', now, {
      trade: { position, price, profitInr: netPnlInr },
      symbol: position.symbol,
      tuuid: position.tuuid,
      price,
      entryPrice: position.entryPrice,
      peakPrice: position.peakPrice,
      pnlPct:
        price === null ? null : round(((price - position.entryPrice) / position.entryPrice) * 100),
      netPnlInr,
      stopSpot: position.stopSpot,
      premiumStop: position.premiumStop,
      setup: position.setup ?? 'bot',
      lockArmed: isRiderTrade(position)
        ? this.profitLockPrice(position) !== null
        : position.peakPrice >= position.entryPrice + this.params.profitLockInr,
      profitLockPrice: this.profitLockPrice(position),
      ...(position.wallTarget !== undefined ? { optionWall: position.wallTarget } : {}),
      ...(position.wallStop !== undefined ? { wallStop: position.wallStop } : {}),
    });
    return stored;
  }

  /**
   * A bot trade is sold once the index reaches the analyst zone noted at its buy
   * (analystLevelExit.ts), even after its profit lock has armed. Never a VWAP rider trade.
   */
  private atAnalystLevel(position: OpenTrade, spot: number | undefined): boolean {
    const rule = this.params.analystLevelExit;
    return (
      !isRiderTrade(position) &&
      rule !== null &&
      position.levelTarget !== undefined &&
      analystLevelReached(position.levelTarget, position.side, spot ?? null, rule)
    );
  }

  /** Reads the option wall of an open VWAP rider trade again, as it moves during the day. */
  private updateOptionWall(
    position: OpenTrade,
    view: MarketView,
    reading: IndexReading | null,
  ): void {
    const data = view.indexes.find((item) => item.index === position.index);
    if (!isRiderTrade(position) || this.params.rider.wallExit === null || !data || !reading) {
      return;
    }
    const { callWall, putWall } = reading;
    position.wallTarget = riderWallNow(
      position,
      { callWall, putWall, chain: data.chain },
      this.params,
    );
  }

  /**
   * True when the index is at the option wall of a VWAP rider trade, or past it. Checked at the
   * 5-minute reviews only, as in the backtest, also inside the minimum hold. Never a bot trade.
   */
  private atOptionWall(position: OpenTrade, spot: number | undefined): boolean {
    return isRiderTrade(position) && riderWallReached(position, spot ?? null, this.params);
  }

  /**
   * At the option wall the stop-loss of a VWAP rider trade moves up to `wallExit.stopGapInr` under
   * the option's price; it never moves down. If the wall breaks, the trade goes on.
   */
  private raiseWallStop(position: OpenTrade, price: number | null): void {
    const rule = this.params.rider.wallExit;
    if (rule === null || price === null) {
      return;
    }
    const stop = Number((price - rule.stopGapInr).toFixed(2));
    position.wallStop = Math.max(position.wallStop ?? 0, stop);
  }

  /** The exit rules of the setup that bought the trade: the VWAP rider's, or the bot's own. */
  private exitCheck(input: {
    now: Date;
    position: OpenTrade;
    quote: MarketQuote | null;
    price: number | null;
    spot: number | null;
    reading?: IndexReading | null;
  }): ExitCheck {
    const { now, position } = input;
    if (isRiderTrade(position)) {
      return checkRiderExit({ now, position, reading: input.reading ?? null }, this.params);
    }
    return checkPositionExit(
      {
        now,
        position,
        price: exitCheckPrice(input.quote, input.price),
        lastPrice: input.price,
        spot: input.spot,
        ...(input.reading !== undefined ? { reading: input.reading } : {}),
      },
      this.params,
    );
  }

  /**
   * Moves the chart stop up to each new swing low after entry (down to each new swing high for a
   * put), less the buffer; it never loosens.
   */
  private trailStop(position: OpenTrade, reading: IndexReading | null): void {
    if (position.stopSpot === null || !reading?.chart) {
      return;
    }
    const next = trailStopSpot(reading.chart, position.side, position.enteredAt, this.params.chart);
    if (next === null) {
      return;
    }
    const tighter = position.side === 'CE' ? next > position.stopSpot : next < position.stopSpot;
    if (tighter) {
      position.stopSpot = Number(next.toFixed(2));
    }
  }

  /**
   * 15-second monitor: only the stop-loss orders placed at BUY (and stale/15:15). The start-up
   * check of restored trades runs every exit rule.
   */
  private async checkOpenTradesNow(trigger: 'monitor' | 'startup'): Promise<void> {
    const symbols = this.openTrades.map((trade) => trade.symbol);
    if (symbols.length === 0) {
      return;
    }
    const now = this.now();
    let quotes: Record<string, MarketQuote> = {};
    let spots: Partial<Record<IndexOptionName, number>> = {};
    try {
      ({ quotes, spots } = await this.feed.quotePositions(symbols));
    } catch (error: unknown) {
      this.logger.warn({ err: error, symbols }, 'Position quote failed.');
    }
    await this.forEachOpenTrade((trade) =>
      this.checkOpenTradeNow(trade, quotes[trade.symbol] ?? null, spots, now, trigger),
    );
  }

  private async checkOpenTradeNow(
    position: OpenTrade,
    quote: MarketQuote | null,
    spots: Partial<Record<IndexOptionName, number>>,
    now: Date,
    trigger: 'monitor' | 'startup',
  ): Promise<void> {
    // A position from an earlier day is sold at once; today's prices must not move its best/worst.
    const stale = istClock(position.enteredAt).ymd < istClock(now).ymd;
    if (trigger === 'monitor') {
      // Between full reviews only the stop-loss order and a bot trade's analyst level are
      // watched. The best price (and so the ratchet) moves only at the reviews, so small dips
      // between them do not sell the trade.
      const sold = await this.checkStopOrderNow({ position, quote, now, trigger, spots });
      if (sold === null && this.atAnalystLevel(position, spots[position.index])) {
        await this.storeExit({ position, quote, reason: 'analyst-level', now, trigger, spots });
      }
      return;
    }
    const price = stale ? null : this.trackPrice(position, quote);
    const check = this.exitCheck({
      now,
      position,
      quote,
      price,
      spot: spots[position.index] ?? null,
    });
    if (check.action === 'EXIT') {
      await this.storeExit({ position, quote, reason: check.reason, now, trigger, spots });
    }
  }

  /**
   * Checks the stop-loss order placed at BUY against every price traded since its last check.
   * Returns null while the order rests; otherwise the rows stored: the sale, or 0 when the
   * order triggered without filling and now waits to be re-priced to the bid.
   */
  private async checkStopOrderNow(input: {
    position: OpenTrade;
    quote: MarketQuote | null;
    now: Date;
    trigger: DecisionSnapshot['trigger'];
    spots: Partial<Record<IndexOptionName, number>>;
    view?: MarketView;
    readings?: IndexReading[];
  }): Promise<number | null> {
    const { position, quote, now } = input;
    const lastPrice = quote?.lastPrice && quote.lastPrice > 0 ? quote.lastPrice : null;
    // A position from an earlier day is sold at once, whatever traded since.
    const boughtToday = istClock(position.enteredAt).ymd === istClock(now).ymd;
    const bars = boughtToday
      ? await this.feed.minuteBarsSince(
          position.symbol,
          position.token,
          position.stopCheckedFrom,
          now,
        )
      : [];
    const repriceAt = this.stopRepriceAt(position);
    const check = checkStopOrder(
      {
        now,
        position,
        bars,
        lastPrice,
        bid: quote?.bid ?? null,
        reprice: repriceAt !== null && now.getTime() >= repriceAt,
      },
      this.params,
    );
    if (check.action === 'EXIT') {
      return this.storeExit({ ...input, reason: check.reason });
    }
    if (check.action === 'SOLD') {
      return this.storeExit({
        ...input,
        reason: stopReason(position, this.params, now),
        stopFillPrice: check.price,
      });
    }
    if (lastPrice !== null) {
      this.lastQuotedPriceBySymbol[position.symbol] = lastPrice;
    }
    if (check.action === 'UNFILLED') {
      if (position.stopTriggeredAt === null) {
        position.stopTriggeredAt = now;
        this.scheduleStopReprice();
      }
      return 0;
    }
    // The newest candle may still be forming, so the next check reads it again.
    const newest = bars.at(-1);
    if (newest) {
      position.stopCheckedFrom = new Date(newest.t);
    }
    return null;
  }

  /** Live loop only: checks a triggered, unfilled stop-loss order again once it can be re-priced. */
  private scheduleStopReprice(): void {
    if (!this.running) {
      return;
    }
    const timer = setTimeout(() => {
      void this.monitorTick();
    }, this.params.stopRepriceSeconds * 1_000);
    timer.unref?.();
  }

  /** Rebuilds the open trades from the DB on start; closes them at once if they are from an earlier day. */
  private async restoreOpenTrades(): Promise<void> {
    this.openTrades = [];
    for (const trade of await findOpenTrades(this.simulationId)) {
      await this.restoreOpenTrade(trade);
    }
    const today = istClock(this.now()).ymd;
    if (this.openTrades.some((trade) => istClock(trade.enteredAt).ymd < today)) {
      await this.checkOpenTradesNow('startup');
    }
  }

  private async restoreOpenTrade(trade: OpenTradeRecord): Promise<void> {
    const index = indexNameFromOptionSymbol(trade.symbol);
    const side = optionSideFromSymbol(trade.symbol);
    const buySnapshot = parseDecisionSnapshot(trade.buySnapshot);
    const bought = buySnapshot?.position;
    const latest = parseDecisionSnapshot(trade.latestSnapshot)?.position;
    const entryPrice = trade.buyPrice ?? bought?.entryPrice ?? trade.holdPrices[0] ?? null;
    if (!index || !side || entryPrice === null || !(entryPrice > 0)) {
      await this.closeUnrestorableTrade(trade);
      return;
    }
    const seenPrices = [entryPrice, ...trade.holdPrices];
    // A strong-day rider trade was bought with more than 1 lot (its units are in `lotSize`).
    const boughtLots = buySnapshot?.entry?.lots ?? 1;
    const position: OpenTrade = {
      tuuid: trade.tuuid ?? randomUUID(),
      symbol: trade.symbol,
      index,
      side,
      strike: bought?.strike ?? strikeFromOptionSymbol(trade.symbol),
      expiry: bought?.expiry ?? null,
      token: trade.instrumentToken,
      entryPrice,
      enteredAt: trade.enteredAt,
      peakPrice: Math.max(...seenPrices, latest?.peakPrice ?? entryPrice),
      troughPrice: Math.min(...seenPrices, latest?.troughPrice ?? entryPrice),
      lotSize: bought?.lotSize ?? null,
      entryDelta: bought?.entryDelta ?? null,
      entrySpot: buySnapshot?.spots[index] ?? null,
      // The latest HOLD carries the trailed stop; the BUY carries the planned one.
      stopSpot: latest?.stopSpot ?? buySnapshot?.entry?.plan?.stopSpot ?? null,
      premiumStop: latest?.premiumStop ?? buySnapshot?.entry?.plan?.premiumStop ?? null,
      // A VWAP rider trade keeps its own exits after a restart.
      setup: buySnapshot?.entry?.setup ?? bought?.setup ?? 'bot',
      ...(buySnapshot?.entry?.riderStrongDay ? { riderStrongDay: true } : {}),
      ...(boughtLots > 1 ? { lots: boughtLots } : {}),
      ...(buySnapshot?.entry?.reversal ? { reversal: true } : {}),
      // A bot trade keeps the analyst zone where it is sold.
      ...(buySnapshot?.entry?.levelTarget ? { levelTarget: buySnapshot.entry.levelTarget } : {}),
      // A VWAP rider trade keeps its option wall from the last review until the next one reads it.
      ...(latest?.wallTarget !== undefined
        ? { wallTarget: latest.wallTarget }
        : buySnapshot?.entry?.wallTarget !== undefined
          ? { wallTarget: buySnapshot.entry.wallTarget }
          : {}),
      // It also keeps the stop-loss that was moved up at the wall.
      ...(latest?.wallStop !== undefined ? { wallStop: latest.wallStop } : {}),
      // The stop-loss order is checked again from the buy, in case it triggered while stopped.
      stopCheckedFrom: trade.enteredAt,
      stopTriggeredAt: null,
    };
    if (this.profitLockPrice(position) !== null || position.wallStop !== undefined) {
      // The stop was raised after the buy, so only prices since the last stored row count.
      position.stopCheckedFrom = trade.latestAt;
    }
    this.openTrades.push(position);
    this.applyDecisionState('HOLD');
  }

  /**
   * Stores a SELL for an open trade that cannot be rebuilt (e.g. a leftover stock BUY or a row
   * with no entry price), so it does not count as open and the loop can trade again.
   */
  private async closeUnrestorableTrade(trade: OpenTradeRecord): Promise<void> {
    const now = this.now();
    const tuuid = trade.tuuid ?? randomUUID();
    const rationale = describeUnrestorableExit({
      symbol: trade.symbol,
      exitPrice: trade.lastPrice,
      buyPrice: trade.buyPrice,
    });
    await this.persist({
      asOf: now,
      batch: { decisions: [{ symbol: trade.symbol, action: 'EXIT', rationale }] },
      lastPriceBySymbol: { [trade.symbol]: trade.lastPrice },
      priorBuyPriceBySymbol: { [trade.symbol]: trade.buyPrice?.toFixed(4) ?? null },
      tokenBySymbol: { [trade.symbol]: trade.instrumentToken },
      tuuidBySymbol: { [trade.symbol]: tuuid },
      marketSnapshotBySymbol: {
        [trade.symbol]: this.snapshot({
          now,
          trigger: 'startup',
          spots: {},
          view: null,
          readings: [],
          blockedBy: [],
          leaning: null,
          exit: { reason: 'unrestorable', priceSource: 'last-known' },
        }),
      },
    });
    this.recordDayRow({
      action: 'EXIT',
      decidedAt: now,
      buyPrice: trade.buyPrice,
      sellPrice: trade.lastPrice,
      trigger: 'startup',
      netPnlInr: null,
    });
    this.applyDecisionState('EXIT');
    this.logger.warn(
      { symbol: trade.symbol, tuuid, exitPrice: trade.lastPrice },
      'Open trade could not be restored; stored a SELL for it so the loop can trade again.',
    );
  }

  private async storeBuy(input: {
    view: MarketView;
    readings: IndexReading[];
    now: Date;
    reading: IndexReading;
    /** Contracts that passed every check, best first; the first one is bought. */
    candidates: ContractCandidate[];
    /** The rules buying it; the bot's own unless the VWAP rider says otherwise. */
    setup?: TradeSetup;
    /** VWAP rider only: bought on a strong day, so it is not sold on the VWAP check. */
    riderStrongDay?: boolean;
    /** VWAP rider only: why the day is strong, for the BUY rationale. */
    strongDayReasons?: RiderStrongDayReason[];
    /** VWAP rider only: % of NIFTY's biggest stocks that moved its way; null when not checked. */
    bigStocksPct?: number | null;
    /** VWAP rider's second trade only: its first one, which is still open. */
    firstTrade?: OpenTrade;
    /** Zone reversal only (a bot trade): the zone and the candle that turned at it. */
    zone?: { zone: Zone; pattern: CandlePatternName };
    /** Reversal trade only, the rider's or the bot's: the turn it waited for. */
    reversal?: WaitingReversal;
  }): Promise<number> {
    const setup = input.setup ?? 'bot';
    const rider = setup === 'vwap-rider';
    // The bot buys only while nothing is open. A bot trade does not hold back the rider, but beside
    // a trade of its own it buys only the second one, and only beside the first.
    const other = this.openTrades.find(
      (trade) => trade !== input.firstTrade && (!rider || isRiderTrade(trade)),
    );
    if (other) {
      throw new Error(
        `A trade is already open (${other.symbol}, tuuid ${other.tuuid}); BUY refused.`,
      );
    }
    const candidate = input.candidates[0];
    if (!candidate) {
      throw new Error('A BUY needs at least one contract that passed the checks.');
    }
    const riderParams =
      input.firstTrade || input.reversal?.second ? secondTradeParams(this.params) : this.params;
    const onlyOne = input.candidates.length === 1;
    const pickedBy = onlyOne ? 'only-candidate' : 'top-ranked';
    const fillPrice = candidate.ask;
    const riderStop = rider ? riderPremiumStop(fillPrice, this.params) : null;
    // A strong-day rider trade is bought with `rider.strongDayLots` lots; everything else with 1.
    const lots = rider ? riderLots(input.riderStrongDay === true, this.params) : 1;
    const quantity = candidate.lotSize * lots;
    const entrySpot = input.view.spots[candidate.index] ?? input.reading.spot ?? null;
    // A bot trade notes the analyst zone ahead, where it is sold; a rider trade the option wall
    // ahead, where its stop-loss moves up.
    const levelTarget =
      rider || this.params.analystLevelExit === null
        ? null
        : analystLevelTarget(
            { side: candidate.side, spot: entrySpot, week: this.weekLevels(input.view.todayYmd) },
            this.params.analystLevelExit,
          );
    const wallTarget = rider
      ? riderWallTarget(
          {
            side: candidate.side,
            spot: entrySpot,
            callWall: input.reading.callWall,
            putWall: input.reading.putWall,
          },
          this.params,
        )
      : null;
    const feeInr =
      lots === 1
        ? candidate.feeInr
        : estimateOptionsRoundTripCost({
            buyPremium: fillPrice,
            sellPremium: fillPrice * (1 + this.params.targetNetPnlPct / 100),
            quantity,
          }).totalInr;
    const position: OpenTrade = {
      tuuid: randomUUID(),
      symbol: candidate.symbol,
      index: candidate.index,
      side: candidate.side,
      strike: candidate.strike,
      expiry: candidate.expiry,
      token: candidate.token,
      entryPrice: fillPrice,
      enteredAt: input.now,
      peakPrice: fillPrice,
      troughPrice: fillPrice,
      // Units bought: lots × the exchange lot size. P&L and charges use it as the quantity.
      lotSize: quantity,
      entryDelta: candidate.delta,
      entrySpot,
      // A rider trade has no chart stop and a fixed stop on the option price.
      stopSpot: rider ? null : (candidate.plan?.stopSpot ?? null),
      premiumStop: riderStop ?? candidate.plan?.premiumStop ?? null,
      setup,
      ...(rider ? { riderStrongDay: input.riderStrongDay === true } : {}),
      ...(lots > 1 ? { lots } : {}),
      ...(input.reversal ? { reversal: true } : {}),
      ...(levelTarget ? { levelTarget } : {}),
      ...(rider && this.params.rider.wallExit !== null ? { wallTarget } : {}),
      // The stop-loss order is placed the moment the buy fills.
      stopCheckedFrom: input.now,
      stopTriggeredAt: null,
    };
    const chartPlan = rider ? undefined : input.reading.chart?.plans[candidate.side];
    const plan =
      candidate.plan && chartPlan
        ? {
            ...candidate.plan,
            targetKind: chartPlan.targetKind,
            rewardToRisk: Number(chartPlan.rewardToRisk.toFixed(2)),
          }
        : null;
    const rationale =
      riderStop !== null
        ? describeRiderBuy({
            now: input.now,
            candidate,
            fillPrice,
            premiumStop: riderStop,
            strongDay: input.riderStrongDay === true,
            strongDayReasons: input.strongDayReasons ?? [],
            vixPct: input.view.backdrop.vixPct,
            gapPct: input.view.backdrop.gapPct,
            lots,
            wallTarget,
            bigStocksPct: input.bigStocksPct ?? null,
            ...(input.firstTrade ? { firstTradeAt: input.firstTrade.enteredAt } : {}),
            ...(input.reversal ? { reversal: input.reversal } : {}),
            params: riderParams,
          })
        : describeBuy({
            now: input.now,
            candidate,
            fillPrice,
            reading: input.reading,
            candidateCount: input.candidates.length,
            params: this.params,
            ...(input.zone ? { zone: input.zone } : {}),
            ...(input.reversal ? { reversal: input.reversal } : {}),
            ...(levelTarget ? { levelTarget } : {}),
          });
    if (rider) {
      // Bought after all, on a restart inside the check time: no turn to wait for any more.
      this.waitingReversals.rider = null;
    }
    const meta: DecisionMeta = {
      confidence: Math.abs(input.reading.score) / SIGNAL_NAMES.length,
    };
    const stored = await this.persist({
      asOf: input.now,
      batch: { decisions: [{ symbol: candidate.symbol, action: 'BUY', rationale }] },
      lastPriceBySymbol: { [candidate.symbol]: fillPrice },
      tokenBySymbol: { [candidate.symbol]: candidate.token },
      tuuidBySymbol: { [candidate.symbol]: position.tuuid },
      metaBySymbol: { [candidate.symbol]: meta },
      marketSnapshotBySymbol: {
        [candidate.symbol]: this.snapshot({
          now: input.now,
          trigger: 'cycle',
          spots: input.view.spots,
          view: input.view,
          readings: input.readings,
          blockedBy: [],
          leaning: null,
          entry: {
            index: candidate.index,
            side: candidate.side,
            score: input.reading.score,
            chosen: candidate.symbol,
            pickedBy,
            pickerNote: rider
              ? `VWAP rider: the ask nearest ₹${riderParams.rider.targetPremium} of ${input.candidates.length}.`
              : onlyOne
                ? 'Only one contract passed the checks.'
                : this.params.botTargetPremium !== null
                  ? `Top-ranked of ${input.candidates.length}: the ask nearest ₹${this.params.botTargetPremium}.`
                  : `Top-ranked of ${input.candidates.length}: the strike closest to delta ${this.params.targetDelta}.`,
            candidates: input.candidates.map((item) => ({
              symbol: item.symbol,
              strike: item.strike,
              ask: item.ask,
              spreadPct: item.spreadPct,
              delta: item.delta,
              ivToHv: item.ivToHv,
              rank: item.rank,
            })),
            ...(plan ? { plan } : {}),
            setup,
            ...(rider ? { riderStrongDay: input.riderStrongDay === true, lots } : {}),
            ...(typeof input.bigStocksPct === 'number' ? { bigStocksPct: input.bigStocksPct } : {}),
            ...(input.zone ? { zone: { ...input.zone.zone, pattern: input.zone.pattern } } : {}),
            ...(levelTarget ? { levelTarget } : {}),
            ...(wallTarget !== null ? { wallTarget } : {}),
            ...(input.reversal ? { reversal: input.reversal } : {}),
          },
          position: this.positionSnapshot(position, input.now, candidate.ltp),
          fees: { totalInr: feeInr, lotSize: quantity },
        }),
      },
    });
    this.openTrades.push(position);
    this.recordDayRow({
      action: 'BUY',
      decidedAt: input.now,
      buyPrice: fillPrice,
      sellPrice: null,
      trigger: 'cycle',
      netPnlInr: null,
      setup,
    });
    this.lastQuotedPriceBySymbol[candidate.symbol] = candidate.ltp;
    this.applyDecisionState('BUY');
    // In the background: trading never waits for the sound.
    void this.siren?.play('BUY');
    this.logDecision('BUY', input.now, {
      trade: { position, price: fillPrice, profitInr: null },
      symbol: candidate.symbol,
      tuuid: position.tuuid,
      fillPrice,
      pickedBy,
      setup,
      ...(input.zone
        ? {
            zone: `${input.zone.zone.kind} ${input.zone.zone.low}–${input.zone.zone.high} (${input.zone.zone.from})`,
            pattern: input.zone.pattern,
          }
        : {}),
      ...(riderStop !== null
        ? {
            premiumStop: riderStop,
            riderStrongDay: input.riderStrongDay === true,
            lots,
            bigStocksPct: input.bigStocksPct ?? null,
          }
        : {}),
      ...(levelTarget
        ? { analystLevel: `${levelTarget.kind} ${levelTarget.low}–${levelTarget.high}` }
        : {}),
      ...(input.reversal ? { reversal: input.reversal } : {}),
      score: input.reading.score,
      ...(plan
        ? {
            stopSpot: plan.stopSpot,
            premiumStop: plan.premiumStop,
            lockPrice: plan.lockPrice,
            targetPrice: plan.targetPrice,
            maxLossInr: plan.maxLossInr,
            rewardToRisk: plan.rewardToRisk,
          }
        : {}),
    });
    return stored;
  }

  private async storeSkip(input: {
    view: MarketView;
    readings: IndexReading[];
    now: Date;
    blockedBy: GateId[];
    leaning: Leaning | null;
    reading: IndexReading | null;
    detail?: string;
  }): Promise<number> {
    const [open] = this.openTrades;
    if (open) {
      throw new Error(
        `A trade is open (${open.symbol}, tuuid ${open.tuuid}); only HOLD or EXIT are allowed.`,
      );
    }
    const shadow = input.leaning ? this.shadowContract(input.view, input.leaning) : null;
    const index =
      input.leaning?.index ?? input.reading?.index ?? this.decisionIndexes[0] ?? 'NIFTY';
    const data = input.view.indexes.find((item) => item.index === index);
    // A SKIP is not a trade, so it is stored under the index futures contract, never an option;
    // the option it would have bought stays in the snapshot's `leaning`.
    const row = data?.futures
      ? { symbol: data.futures.symbol, price: data.futuresPrice, token: data.futures.token }
      : {
          symbol: shadow?.symbol ?? index,
          price: shadow?.premium ?? null,
          token: shadow?.token ?? null,
        };
    const { symbol } = row;
    const rationale = describeSkip({
      now: input.now,
      blockedBy: input.blockedBy,
      leaning: input.leaning,
      reading: input.reading,
      params: this.params,
      ...(input.detail ? { detail: input.detail } : {}),
    });
    const stored = await this.persist({
      asOf: input.now,
      batch: { decisions: [{ symbol, action: 'SKIP', rationale }] },
      lastPriceBySymbol: { [symbol]: row.price },
      tokenBySymbol: { [symbol]: row.token },
      marketSnapshotBySymbol: {
        [symbol]: this.snapshot({
          now: input.now,
          trigger: 'cycle',
          spots: input.view.spots,
          view: input.view,
          readings: input.readings,
          blockedBy: input.blockedBy,
          leaning: input.leaning
            ? {
                ...input.leaning,
                symbol: shadow?.symbol ?? null,
                premium: shadow?.premium ?? null,
                delta: shadow?.delta ?? null,
              }
            : null,
        }),
      },
    });
    this.applyDecisionState('SKIP');
    const score = input.reading?.score ?? null;
    this.logDecision('SKIP', input.now, {
      symbol,
      blockedBy: input.blockedBy,
      score,
      leaning: input.leaning
        ? `${input.leaning.index} ${input.leaning.side} (score ${input.leaning.score})`
        : null,
      wouldBuy: shadow?.symbol ?? null,
      skipped: { blockedBy: input.blockedBy, score, wouldBuy: shadow?.option ?? null },
    });
    return stored;
  }

  private async storeExit(input: {
    position: OpenTrade;
    quote: MarketQuote | null;
    reason: ExitReason;
    now: Date;
    trigger: DecisionSnapshot['trigger'];
    spots: Partial<Record<IndexOptionName, number>>;
    view?: MarketView;
    readings?: IndexReading[];
    /** The price the stop-loss order filled at; the sale is recorded at it. */
    stopFillPrice?: number;
  }): Promise<number> {
    const { position } = input;
    const squareOffPrice =
      input.reason === 'stale-position' ? await this.squareOffPrice(position) : null;
    const stopFillPrice = input.stopFillPrice ?? null;
    const last = input.quote?.lastPrice && input.quote.lastPrice > 0 ? input.quote.lastPrice : null;
    const bid = input.quote?.bid ?? null;
    const exitPrice =
      squareOffPrice ??
      stopFillPrice ??
      bid ??
      last ??
      this.lastQuotedPriceBySymbol[position.symbol] ??
      null;
    const priceSource =
      squareOffPrice !== null
        ? 'square-off-candle'
        : stopFillPrice !== null
          ? 'stop-order'
          : bid !== null
            ? 'bid'
            : last !== null
              ? 'last-trade'
              : 'last-known';
    // Held until the square-off of the day it was bought when priced from that day's candle.
    const exitAt =
      squareOffPrice !== null
        ? istTimeOnDay(position.enteredAt, this.squareOffMinuteFor(position))
        : input.now;
    const netPnlInr = this.netPnlInr(position, exitPrice);
    const rationale = describeExit({
      now: exitAt,
      position,
      exitPrice,
      reason: input.reason,
      netPnlInr,
      params: this.params,
      pricedAtSquareOff: squareOffPrice !== null,
    });
    const stored = await this.persist({
      asOf: input.now,
      batch: { decisions: [{ symbol: position.symbol, action: 'EXIT', rationale }] },
      lastPriceBySymbol: { [position.symbol]: exitPrice },
      priorBuyPriceBySymbol: { [position.symbol]: position.entryPrice.toFixed(4) },
      tokenBySymbol: { [position.symbol]: position.token },
      tuuidBySymbol: { [position.symbol]: position.tuuid },
      marketSnapshotBySymbol: {
        [position.symbol]: this.snapshot({
          now: input.now,
          trigger: input.trigger,
          spots: input.spots,
          view: input.view ?? null,
          readings: input.readings ?? [],
          blockedBy: [],
          leaning: null,
          position: this.positionSnapshot(position, exitAt, squareOffPrice ?? last ?? exitPrice),
          exit: { reason: input.reason, priceSource },
          ...(position.lotSize
            ? {
                fees: {
                  totalInr:
                    exitPrice === null
                      ? 0
                      : estimateOptionsRoundTripCost({
                          buyPremium: position.entryPrice,
                          sellPremium: exitPrice,
                          quantity: position.lotSize,
                        }).totalInr,
                  lotSize: position.lotSize,
                },
              }
            : {}),
        }),
      },
    });
    this.openTrades = this.openTrades.filter((trade) => trade !== position);
    this.recordDayRow({
      action: 'EXIT',
      decidedAt: input.now,
      buyPrice: position.entryPrice,
      sellPrice: exitPrice,
      trigger: input.trigger,
      netPnlInr,
      setup: position.setup ?? 'bot',
    });
    this.applyDecisionState('EXIT');
    void this.siren?.play('EXIT');
    this.logDecision('EXIT', input.now, {
      trade: { position, price: exitPrice, profitInr: netPnlInr },
      symbol: position.symbol,
      tuuid: position.tuuid,
      setup: position.setup ?? 'bot',
      reason: input.reason,
      exitPrice,
      priceSource,
      trigger: input.trigger,
      netPnlInr,
    });
    return stored;
  }

  /**
   * Close of the option's last 5-minute bar before the square-off on the day it was bought, so a
   * position left open overnight is recorded at the price it should have been sold at.
   */
  private async squareOffPrice(position: OpenTrade): Promise<number | null> {
    if (position.token === null || position.token <= 0) {
      return null;
    }
    const squareOff = istTimeOnDay(position.enteredAt, this.squareOffMinuteFor(position));
    try {
      const bars = await this.kite.getFiveMinuteCandles(
        position.token,
        formatIstWallClock(new Date(squareOff.getTime() - SQUARE_OFF_LOOKBACK_MS)),
        formatIstWallClock(squareOff),
      );
      const close = bars.filter((bar) => Date.parse(bar.t) < squareOff.getTime()).at(-1)?.c;
      return close !== undefined && close > 0 ? close : null;
    } catch (error: unknown) {
      this.logger.warn(
        { err: error, symbol: position.symbol },
        'Square-off candle failed; pricing the stale position at the current quote.',
      );
      return null;
    }
  }

  /** The minute a trade must be sold by: 15:10 for a VWAP rider trade, else the bot's square-off. */
  private squareOffMinuteFor(position: OpenPosition): number {
    return isRiderTrade(position) ? this.params.rider.squareOffMinute : this.params.squareOffMinute;
  }

  /** Updates the last price and the best/worst premium seen; returns the usable price. */
  private trackPrice(position: OpenPosition, quote: MarketQuote | null): number | null {
    const price = quote?.lastPrice && quote.lastPrice > 0 ? quote.lastPrice : null;
    if (price !== null) {
      position.peakPrice = Math.max(position.peakPrice, price);
      position.troughPrice = Math.min(position.troughPrice, price);
      this.lastQuotedPriceBySymbol[position.symbol] = price;
    }
    return price;
  }

  private netPnlInr(position: OpenPosition, price: number | null): number | null {
    if (position.lotSize === null || price === null) {
      return null;
    }
    const costs = estimateOptionsRoundTripCost({
      buyPremium: position.entryPrice,
      sellPremium: price,
      quantity: position.lotSize,
    });
    return round((price - position.entryPrice) * position.lotSize - costs.totalInr);
  }

  /** The contract a SKIP would have bought, so the review can estimate what was missed. */
  private shadowContract(
    view: MarketView,
    leaning: Leaning,
  ): {
    symbol: string;
    /** Its name for the terminal. */
    option: string;
    premium: number | null;
    delta: number | null;
    token: number;
  } | null {
    const data = view.indexes.find((item) => item.index === leaning.index);
    if (!data || data.spot === null) {
      return null;
    }
    const spot = data.spot;
    const { candidates } = buildCandidates(
      {
        chain: data.chain,
        index: leaning.index,
        side: leaning.side,
        spot,
        step: data.step,
        todayYmd: view.todayYmd,
        indexDaily: view.indexDaily[leaning.index] ?? [],
      },
      this.params,
    );
    const best = candidates[0];
    if (best) {
      return {
        symbol: best.symbol,
        option: optionName(best),
        premium: best.ask,
        delta: best.delta,
        token: best.token,
      };
    }
    const nearest = data.chain
      .filter((row) => row.side === leaning.side && row.ltp !== null)
      .sort((left, right) => Math.abs(left.strike - spot) - Math.abs(right.strike - spot))[0];
    return nearest
      ? {
          symbol: nearest.symbol,
          option: optionName(nearest),
          premium: nearest.ask ?? nearest.ltp,
          delta: null,
          token: nearest.token,
        }
      : null;
  }

  private positionSnapshot(
    position: OpenPosition,
    now: Date,
    lastPrice: number | null,
  ): NonNullable<DecisionSnapshot['position']> {
    return {
      symbol: position.symbol,
      index: position.index,
      side: position.side,
      strike: position.strike,
      expiry: position.expiry,
      lotSize: position.lotSize,
      entryPrice: position.entryPrice,
      enteredAt: position.enteredAt.toISOString(),
      heldMinutes: minutesBetween(position.enteredAt, now),
      lastPrice,
      pnlPct: round(pctChange(position.entryPrice, lastPrice)),
      netPnlInr: this.netPnlInr(position, lastPrice),
      peakPrice: position.peakPrice,
      troughPrice: position.troughPrice,
      entryDelta: position.entryDelta,
      stopSpot: position.stopSpot,
      premiumStop: position.premiumStop,
      profitLockPrice: this.profitLockPrice(position),
      setup: position.setup ?? 'bot',
      ...(position.riderStrongDay !== undefined ? { riderStrongDay: position.riderStrongDay } : {}),
      ...(position.wallTarget !== undefined ? { wallTarget: position.wallTarget } : {}),
      ...(position.wallStop !== undefined ? { wallStop: position.wallStop } : {}),
    };
  }

  /**
   * Price the ratcheting profit lock sells below (the buy price once the option is ₹10 up, then
   * ₹5 higher for every further ₹5; for a VWAP rider trade, 60% of its best gain once it is ₹50
   * up); null until armed.
   */
  private profitLockPrice(position: OpenPosition): number | null {
    if (isRiderTrade(position)) {
      const lock = riderLockPrice(position, this.params);
      return lock === null ? null : round(lock);
    }
    const level = profitLockLevelInr(position.entryPrice, position.peakPrice, this.params);
    return level === null ? null : round(position.entryPrice + level);
  }

  private snapshot(input: {
    now: Date;
    trigger: DecisionSnapshot['trigger'];
    spots: Partial<Record<IndexOptionName, number>>;
    view: MarketView | null;
    readings: readonly IndexReading[];
    blockedBy: readonly GateId[];
    leaning: DecisionSnapshot['leaning'];
    entry?: NonNullable<DecisionSnapshot['entry']>;
    position?: NonNullable<DecisionSnapshot['position']>;
    exit?: NonNullable<DecisionSnapshot['exit']>;
    fees?: NonNullable<DecisionSnapshot['fees']>;
  }): DecisionSnapshot {
    const backdrop = input.view?.backdrop;
    return {
      schema: SNAPSHOT_SCHEMA,
      paramsVersion: paramsVersion(this.params),
      tunables: tunableValues(this.params),
      trigger: input.trigger,
      asOfIst: formatIstTimestamp(input.now),
      spots: Object.fromEntries(
        Object.entries(input.spots).filter(
          (entry): entry is [string, number] => entry[1] !== undefined,
        ),
      ),
      readings: input.readings.map((reading) => ({
        index: reading.index,
        score: reading.score,
        votes: reading.votes,
        rsi: round(reading.rsi, 1),
        futuresPrice: reading.futuresPrice,
        vwap: round(reading.vwap),
        callWall: reading.callWall,
        putWall: reading.putWall,
        pcr: reading.pcr,
        expiryToday: reading.expiryToday,
        dayAverage: round(reading.dayAverage),
        chart: reading.chart
          ? {
              atr: Number(reading.chart.atr.toFixed(2)),
              structure: reading.chart.structure,
              higherTrend: reading.chart.higherTrend,
              burstAtr: round(reading.chart.burstAtr),
              candle: {
                pattern: reading.chart.candle.pattern,
                confirms: reading.chart.candle.confirms,
                closeLocation: Number(reading.chart.candle.closeLocation.toFixed(2)),
                rangeAtr: Number(reading.chart.candle.rangeAtr.toFixed(2)),
                volumeRatio: round(reading.chart.candle.volumeRatio),
              },
              support: round(reading.chart.support?.price ?? null),
              resistance: round(reading.chart.resistance?.price ?? null),
              valueGapAtr: round(reading.chart.valueGapAtr),
              fifteenMinuteCandle: reading.chart.fifteenMinuteCandle,
            }
          : null,
        trendDay: reading.trendDay,
        entryTrigger: reading.trendDayEntry?.trigger ?? null,
      })),
      market: backdrop
        ? {
            vixPct: round(backdrop.vixPct),
            usdInrPct: round(backdrop.usdInrPct, 3),
            crudePct: round(backdrop.crudePct),
            gapPct: round(backdrop.gapPct),
            advancersPct: round(backdrop.advancersPct, 1),
            headlineTone: backdrop.headlineTone,
          }
        : EMPTY_BACKDROP,
      news: input.view?.news ?? {},
      headlines: input.view?.headlines ?? [],
      blockedBy: [...input.blockedBy],
      leaning: input.leaning,
      ...(input.entry ? { entry: input.entry } : {}),
      ...(input.position ? { position: input.position } : {}),
      ...(input.exit ? { exit: input.exit } : {}),
      ...(input.fees ? { fees: input.fees } : {}),
      ...(this.waitingReversals.rider || this.waitingReversals.bot
        ? { waitingReversals: { ...this.waitingReversals } }
        : {}),
      dataGaps: input.view?.dataGaps ?? [],
    };
  }

  /** Keeps the symbols on status and for the market-data session in step with the open trades. */
  private applyDecisionState(action: 'BUY' | 'HOLD' | 'EXIT' | 'SKIP'): void {
    if (this.openTrades.length > 0) {
      const tokens = new Map(this.openTrades.map((trade) => [trade.symbol, trade.token] as const));
      this.includedSymbols = [...tokens.keys()];
      this.sessionStartPayload = {
        instruments: [...tokens].map(([symbol, token]) => ({
          instrumentToken: token && token > 0 ? token : 0,
          exchange: 'NFO',
          tradingsymbol: symbol,
        })),
      };
      return;
    }
    if (action === 'EXIT') {
      this.includedSymbols = [];
      // Keep last instrument visible on status for operators.
      return;
    }
    if (action === 'SKIP' && this.includedSymbols.length === 0) {
      this.sessionStartPayload = { instruments: [] };
    }
  }

  private async backfillShortDailyBars(
    catalog: readonly KiteInstrumentRef[],
    knowledge: { symbols: Record<string, { bars: DailyBar[] }> },
    today: string,
  ): Promise<Record<string, DailyBar[]>> {
    const fromYmd = addCalendarDays(today, -UNIVERSE_BAR_LOOKBACK_DAYS);
    const bars: Record<string, DailyBar[]> = {};
    for (const instrument of catalog) {
      const existing = knowledge.symbols[instrument.tradingsymbol]?.bars ?? [];
      if (existing.length >= UNIVERSE_MIN_BARS_FOR_MOMENTUM) {
        continue;
      }
      try {
        bars[instrument.tradingsymbol] = await this.kite.getDailyCandles(
          instrument.instrumentToken,
          fromYmd,
          today,
        );
      } catch (error: unknown) {
        this.logger.warn(
          { err: error, symbol: instrument.tradingsymbol },
          'Kite daily backfill failed; ranking with stored bars only.',
        );
      }
    }
    return bars;
  }

  private async fetchDailyBars(
    catalog: readonly KiteInstrumentRef[],
    fromYmd: string,
    toYmd: string,
  ): Promise<Record<string, DailyBar[]>> {
    const bars: Record<string, DailyBar[]> = {};
    for (const instrument of catalog) {
      try {
        bars[instrument.tradingsymbol] = await this.kite.getDailyCandles(
          instrument.instrumentToken,
          fromYmd,
          toYmd,
        );
      } catch (error: unknown) {
        this.logger.warn(
          { err: error, symbol: instrument.tradingsymbol },
          'Kite daily historical failed; continuing with empty bars for this symbol.',
        );
        bars[instrument.tradingsymbol] = [];
      }
    }
    return bars;
  }

  private async completeWithRetry(
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    label: 'universe',
  ) {
    return completeJsonWithRetry(this.llm, messages, UNIVERSE_MAX_OUTPUT_TOKENS, this.logger, label);
  }
}
