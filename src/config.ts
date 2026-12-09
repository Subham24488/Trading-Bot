import { z } from 'zod';

const environmentSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    DATABASE_URL: z.string().min(1),
    TRADING_MODE: z.enum(['paper', 'live']).default('paper'),
    MAX_ORDER_NOTIONAL_INR: z.coerce.number().positive().default(5000),
    MAX_ORDERS_PER_RUN: z.coerce.number().int().positive().max(10).default(5),
    DAILY_ORDER_CUTOFF_HOUR: z.coerce.number().int().min(9).max(15).default(14),
    ADMIN_TOKEN: z.string().min(24),
    KITE_API_KEY: z.string().optional(),
    KITE_API_SECRET: z.string().optional(),
    KITE_ACCESS_TOKEN: z.string().optional(),
    KITE_REQUEST_TOKEN: z.string().optional(),
    LIVE_TRADING_ACKNOWLEDGEMENT: z.string().optional(),
    SESSION_START_HOUR: z.coerce.number().int().min(0).max(23).default(9),
    SESSION_END_HOUR: z.coerce.number().int().min(1).max(24).default(15),
    SESSION_TICK_SECONDS: z.coerce.number().int().positive().default(60),
    KITE_WS_MODE: z.enum(['ltp', 'quote', 'full']).default('quote'),
    MAX_SESSION_INSTRUMENTS: z.coerce.number().int().positive().max(200).default(20),
    SESSION_QUOTE_LOG_PATH: z.string().min(1).default('logs/session-quotes.jsonl'),
    LLM_PROVIDER: z.enum(['HF', 'GQ']).default('HF'),
    HF_TOKEN: z.string().optional(),
    HF_BASE_URL: z.string().url().default('https://router.huggingface.co/v1'),
    HF_MODEL: z.string().min(1).default('Qwen/Qwen3-32B:fastest'),
    HF_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    HF_MAX_TOKENS: z.coerce.number().int().positive().max(8192).default(800),
    GROQ_API_KEY: z.string().optional(),
    GROQ_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
    GROQ_MODEL: z.string().min(1).default('llama-3.1-8b-instant'),
    GROQ_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    GROQ_MAX_TOKENS: z.coerce.number().int().positive().max(8192).default(800),
    GROQ_REASONING_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
    LLM_DECISION_INTERVAL_MINUTES: z.coerce.number().int().positive().max(240).default(5),
    LLM_MIN_HOLD_MINUTES: z.coerce.number().int().positive().max(240).default(15),
    LLM_TARGET_NET_PNL_PCT: z.coerce.number().positive().max(100).default(8),
    LLM_NEWS_LOOKBACK_DAYS: z.coerce.number().int().positive().max(90).default(30),
    LLM_NEWS_ITEMS_PER_SYMBOL: z.coerce.number().int().positive().max(20).default(8),
    TRADES_DIR: z.string().min(1).default('trades'),
    UNIVERSE_DIR: z.string().min(1).default('universe'),
    SIMULATION_DIR: z.string().min(1).default('simulations'),
    KITE_INSTRUMENTS_PATH: z.string().min(1).default('data/kite-instruments.json'),
    KITE_INDEX_UNDERLYINGS_PATH: z.string().min(1).default('data/kite-index-underlyings.json'),
    STRATEGY_LEDGER_PATH: z.string().min(1).default('data/strategy-enhancements.json'),
    // Last week's major support and resistance from the weekend analyst lists, used by zone
    // reversals (src/strategy/zoneReversal.ts) and to sell bot trades at the levels
    // (src/strategy/analystLevelExit.ts). Update it each weekend.
    ANALYST_LEVELS_PATH: z.string().min(1).default('data/analyst-levels.json'),
    // VWAP rider (src/strategy/vwapRider.ts): off unless 'true'; in live mode it also needs
    // RIDER_LIVE='true'.
    RIDER_ENABLED: z.enum(['true', 'false']).default('false'),
    RIDER_LIVE: z.enum(['true', 'false']).default('false'),
    // Loud siren on every BUY and EXIT of the live decision loop (src/services/siren.ts).
    SIREN_ENABLED: z.enum(['true', 'false']).default('true'),
  })
  .superRefine((environment, context) => {
    if (
      environment.TRADING_MODE === 'live' &&
      environment.LIVE_TRADING_ACKNOWLEDGEMENT !== 'I_UNDERSTAND_LIVE_TRADING_RISKS'
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'LIVE_TRADING_ACKNOWLEDGEMENT must equal I_UNDERSTAND_LIVE_TRADING_RISKS in live mode.',
        path: ['LIVE_TRADING_ACKNOWLEDGEMENT'],
      });
    }
    if (environment.SESSION_END_HOUR <= environment.SESSION_START_HOUR) {
      context.addIssue({
        code: 'custom',
        message: 'SESSION_END_HOUR must be greater than SESSION_START_HOUR.',
        path: ['SESSION_END_HOUR'],
      });
    }
    if (environment.LLM_PROVIDER === 'HF' && (environment.HF_TOKEN ?? '').trim().length < 8) {
      context.addIssue({
        code: 'custom',
        message: 'HF_TOKEN is required to call Hugging Face Inference.',
        path: ['HF_TOKEN'],
      });
    }
    if (environment.LLM_PROVIDER === 'GQ' && (environment.GROQ_API_KEY ?? '').trim().length < 8) {
      context.addIssue({
        code: 'custom',
        message: 'GROQ_API_KEY is required to call Groq.',
        path: ['GROQ_API_KEY'],
      });
    }
  });

const parsedEnvironment = environmentSchema.parse(process.env);

export const config = {
  environment: parsedEnvironment.NODE_ENV,
  port: parsedEnvironment.PORT,
  logLevel: parsedEnvironment.LOG_LEVEL,
  databaseUrl: parsedEnvironment.DATABASE_URL,
  tradingMode: parsedEnvironment.TRADING_MODE,
  maxOrderNotionalInr: parsedEnvironment.MAX_ORDER_NOTIONAL_INR,
  maxOrdersPerRun: parsedEnvironment.MAX_ORDERS_PER_RUN,
  dailyOrderCutoffHour: parsedEnvironment.DAILY_ORDER_CUTOFF_HOUR,
  adminToken: parsedEnvironment.ADMIN_TOKEN,
  kite: {
    apiKey: parsedEnvironment.KITE_API_KEY,
    apiSecret: parsedEnvironment.KITE_API_SECRET,
    accessToken: parsedEnvironment.KITE_ACCESS_TOKEN,
    requestToken: parsedEnvironment.KITE_REQUEST_TOKEN,
  },
  session: {
    startHour: parsedEnvironment.SESSION_START_HOUR,
    endHour: parsedEnvironment.SESSION_END_HOUR,
    tickSeconds: parsedEnvironment.SESSION_TICK_SECONDS,
    wsMode: parsedEnvironment.KITE_WS_MODE,
    maxInstruments: parsedEnvironment.MAX_SESSION_INSTRUMENTS,
    quoteLogPath: parsedEnvironment.SESSION_QUOTE_LOG_PATH,
  },
  llmProvider: parsedEnvironment.LLM_PROVIDER,
  huggingface: {
    token: (parsedEnvironment.HF_TOKEN ?? '').trim(),
    baseUrl: parsedEnvironment.HF_BASE_URL.replace(/\/$/, ''),
    model: parsedEnvironment.HF_MODEL,
    timeoutMs: parsedEnvironment.HF_TIMEOUT_MS,
    maxTokens: parsedEnvironment.HF_MAX_TOKENS,
  },
  groq: {
    apiKey: (parsedEnvironment.GROQ_API_KEY ?? '').trim(),
    baseUrl: parsedEnvironment.GROQ_BASE_URL.replace(/\/$/, ''),
    model: parsedEnvironment.GROQ_MODEL,
    timeoutMs: parsedEnvironment.GROQ_TIMEOUT_MS,
    maxTokens: parsedEnvironment.GROQ_MAX_TOKENS,
    reasoningEffort: parsedEnvironment.GROQ_REASONING_EFFORT,
  },
  llm: {
    decisionIntervalMinutes: parsedEnvironment.LLM_DECISION_INTERVAL_MINUTES,
    minHoldMinutes: parsedEnvironment.LLM_MIN_HOLD_MINUTES,
    targetNetPnlPct: parsedEnvironment.LLM_TARGET_NET_PNL_PCT,
    newsLookbackDays: parsedEnvironment.LLM_NEWS_LOOKBACK_DAYS,
    newsItemsPerSymbol: parsedEnvironment.LLM_NEWS_ITEMS_PER_SYMBOL,
    tradesDir: parsedEnvironment.TRADES_DIR,
    universeDir: parsedEnvironment.UNIVERSE_DIR,
    simulationDir: parsedEnvironment.SIMULATION_DIR,
    kiteInstrumentsPath: parsedEnvironment.KITE_INSTRUMENTS_PATH,
    kiteIndexUnderlyingsPath: parsedEnvironment.KITE_INDEX_UNDERLYINGS_PATH,
    analystLevelsPath: parsedEnvironment.ANALYST_LEVELS_PATH,
  },
  review: {
    ledgerPath: parsedEnvironment.STRATEGY_LEDGER_PATH,
  },
  rider: {
    enabled: parsedEnvironment.RIDER_ENABLED === 'true',
    live: parsedEnvironment.RIDER_LIVE === 'true',
  },
  siren: {
    enabled: parsedEnvironment.SIREN_ENABLED === 'true',
  },
} as const;
