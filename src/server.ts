import crypto from 'node:crypto';

import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { Decimal } from 'decimal.js';
import Fastify from 'fastify';
import { ZodError } from 'zod';

import { KiteBroker } from './broker/KiteBroker.js';
import { config } from './config.js';
import { database } from './database.js';
import { RiskGate } from './risk/RiskGate.js';
import { AuditService } from './services/AuditService.js';
import { MarketDataSessionService } from './services/MarketDataSessionService.js';
import { SessionControl } from './services/SessionControl.js';
import { SirenPlayer, SIREN_PLAYS } from './services/siren.js';
import { terminalStream } from './services/terminalLog.js';
import { TradingControl } from './services/TradingControl.js';
import { TradingService } from './services/TradingService.js';
import { GroqClient } from './llm/groqClient.js';
import { HuggingFaceClient } from './llm/huggingfaceClient.js';
import { LlmTradeAdvisorService } from './llm/LlmTradeAdvisorService.js';
import { NewsService } from './news/NewsService.js';
import { getCatalogTradingsymbols } from './instruments/kiteInstruments.js';
import { parseSessionStartBody } from './session/sessionStartSchema.js';
import {
  decisionIndexesBodySchema,
  simulateDecisionsBodySchema,
  universeBookBodySchema,
} from './llm/schemas.js';
import { DecisionRunLock } from './llm/decisionRunLock.js';
import { SimulationService } from './simulation/SimulationService.js';
import { reviewTradingSessions } from './review/sessionReview.js';

/** `debug` and `trace` print every log line in full; otherwise the terminal gets the short view. */
const showAllLogs = config.logLevel === 'debug' || config.logLevel === 'trace';
const application = Fastify({
  logger: { level: config.logLevel, ...(showAllLogs ? {} : { stream: terminalStream() }) },
});
application.addContentTypeParser(
  'application/json',
  { parseAs: 'string' },
  (request, body, done) => {
    if (!body || String(body).trim() === '') {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(String(body)));
    } catch (error: unknown) {
      done(error instanceof Error ? error : new Error('Invalid JSON body.'), undefined);
    }
  },
);
const control = new TradingControl();
const broker = new KiteBroker();
const riskGate = new RiskGate({
  maxOrderNotionalInr: new Decimal(config.maxOrderNotionalInr),
  maxOrdersPerRun: config.maxOrdersPerRun,
  catalogSymbols: new Set(getCatalogTradingsymbols()),
});
const tradingService = new TradingService(
  config.tradingMode === 'live' ? 'LIVE' : 'PAPER',
  broker,
  riskGate,
  new AuditService(),
  control,
);
const sessionControl = new SessionControl();
const sessionService = new MarketDataSessionService({
  broker,
  sessionControl,
  logger: application.log,
});
const llmClient = config.llmProvider === 'GQ' ? new GroqClient() : new HuggingFaceClient();
const newsService = new NewsService();
/** The live loop and a simulated replay never run at the same time. */
const decisionRunLock = new DecisionRunLock();
/** Loud siren on every live BUY and EXIT; the simulator below is never given one. */
const siren = config.siren.enabled ? new SirenPlayer({ logger: application.log }) : null;
const llmAdvisor = new LlmTradeAdvisorService({
  llm: llmClient,
  news: newsService,
  kite: broker,
  logger: application.log,
  runLock: decisionRunLock,
  ...(siren ? { siren } : {}),
});
const simulator = new SimulationService({
  llm: llmClient,
  kite: broker,
  news: newsService,
  logger: application.log,
  runLock: decisionRunLock,
});

function hasValidAdminToken(token: unknown): boolean {
  if (typeof token !== 'string') {
    return false;
  }
  const expected = Buffer.from(config.adminToken);
  const received = Buffer.from(token);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

async function requireAdmin(request: {
  headers: Record<string, string | string[] | undefined>;
}): Promise<void> {
  if (!hasValidAdminToken(request.headers['x-admin-token'])) {
    throw Object.assign(new Error('A valid x-admin-token is required.'), { statusCode: 401 });
  }
}

await application.register(cors, { origin: false });

await application.register(swagger, {
  openapi: {
    info: {
      title: 'NSE Trading Bot API',
      description: 'Operational and market-data session APIs for the local trading bot.',
      version: '0.1.0',
    },
    components: {
      securitySchemes: {
        adminToken: {
          type: 'apiKey',
          name: 'x-admin-token',
          in: 'header',
        },
      },
    },
  },
});

await application.register(swaggerUi, {
  routePrefix: '/docs',
});

const sessionInstrumentSchema = {
  type: 'object',
  required: ['instrumentToken', 'exchange', 'tradingsymbol'],
  properties: {
    instrumentToken: { type: 'integer', minimum: 1 },
    exchange: { type: 'string' },
    tradingsymbol: { type: 'string' },
  },
} as const;

const decisionInstrumentSchema = {
  type: 'object',
  properties: {
    instrumentToken: { type: 'integer', minimum: 1 },
    exchange: { type: 'string' },
    tradingsymbol: { type: 'string' },
    currentPrice: { type: ['number', 'null'] },
    algorithm: { type: ['string', 'null'] },
  },
} as const;

const sessionStatusSchema = {
  type: 'object',
  properties: {
    state: { type: 'string', enum: ['stopped', 'running'] },
    running: { type: 'boolean' },
    instruments: { type: 'array', items: sessionInstrumentSchema },
    streamConnected: { type: 'boolean' },
    startedAt: { type: ['string', 'null'] },
    elapsedSeconds: { type: 'integer' },
    lastSnapshotAt: { type: ['string', 'null'] },
    insideMarketWindow: { type: 'boolean' },
    tickSeconds: { type: 'integer' },
  },
} as const;

application.get(
  '/health',
  {
    schema: {
      tags: ['ops'],
      summary: 'Health check',
      response: {
        200: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            mode: { type: 'string' },
          },
        },
      },
    },
  },
  async () => {
    await database.$queryRaw`SELECT 1`;
    return { status: 'ok', mode: config.tradingMode };
  },
);

application.get(
  '/api/v1/readiness',
  {
    schema: {
      tags: ['ops'],
      summary: 'Readiness snapshot',
      response: {
        200: {
          type: 'object',
          properties: {
            mode: { type: 'string' },
            broker: { type: 'string' },
            paused: { type: 'boolean' },
            reason: { type: ['string', 'null'] },
            strategyEnabled: { type: 'boolean' },
          },
        },
      },
    },
  },
  async () => tradingService.getReadiness(),
);

application.get(
  '/api/v1/portfolio',
  {
    schema: {
      tags: ['portfolio'],
      summary: 'Broker portfolio details',
      security: [{ adminToken: [] }],
    },
  },
  async (request) => {
    await requireAdmin(request);
    return tradingService.getPortfolio();
  },
);

application.post(
  '/api/v1/session/start',
  {
    schema: {
      tags: ['session'],
      summary: 'Start market-data session',
      security: [{ adminToken: [] }],
      body: {
        type: 'object',
        required: ['instruments'],
        properties: {
          instruments: {
            type: 'array',
            minItems: 1,
            items: sessionInstrumentSchema,
          },
        },
      },
      response: {
        200: sessionStatusSchema,
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    try {
      const body = parseSessionStartBody(request.body, {
        nfoAllowlist: llmAdvisor
          .getSessionStartPayload()
          .instruments.filter((instrument) => instrument.exchange === 'NFO'),
      });
      return await sessionService.start(body.instruments);
    } catch (error: unknown) {
      if (error instanceof ZodError) {
        throw Object.assign(new Error(error.issues.map((issue) => issue.message).join('; ')), {
          statusCode: 400,
        });
      }
      throw error;
    }
  },
);

application.post(
  '/api/v1/session/stop',
  {
    schema: {
      tags: ['session'],
      summary: 'Stop market-data session',
      security: [{ adminToken: [] }],
      response: {
        200: sessionStatusSchema,
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    return sessionService.stop();
  },
);

application.get(
  '/api/v1/session',
  {
    schema: {
      tags: ['session'],
      summary: 'Market-data session status',
      security: [{ adminToken: [] }],
      response: {
        200: sessionStatusSchema,
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    return sessionService.getStatus();
  },
);

application.post(
  '/api/v1/llm/universe',
  {
    schema: {
      tags: ['llm'],
      summary: 'Rank NSE cash names or NIFTY/BANKNIFTY/FINNIFTY index options; LLM confirms 0–1',
      security: [{ adminToken: [] }],
      body: {
        type: 'object',
        required: ['book'],
        properties: {
          book: { type: 'string', enum: ['equity', 'options'] },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            filePath: { type: 'string' },
            asOfIst: { type: 'string' },
            model: { type: 'string' },
            book: { type: 'string', enum: ['equity', 'options'] },
            newsItemCount: { type: 'integer' },
            knowledgeFile: { type: ['string', 'null'] },
            candidateSymbols: { type: 'array', items: { type: 'string' } },
            includedSymbols: { type: 'array', items: { type: 'string' } },
            unmappedSymbols: { type: 'array', items: { type: 'string' } },
            sessionStartPayload: {
              type: 'object',
              properties: {
                instruments: { type: 'array', items: sessionInstrumentSchema },
              },
            },
            suggestion: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    try {
      const body = universeBookBodySchema.parse(request.body);
      return body.book === 'options'
        ? await llmAdvisor.suggestOptionsUniverse()
        : await llmAdvisor.suggestUniverse();
    } catch (error: unknown) {
      if (error instanceof ZodError) {
        throw Object.assign(new Error(error.issues.map((issue) => issue.message).join('; ')), {
          statusCode: 502,
        });
      }
      throw error;
    }
  },
);

application.get(
  '/api/v1/llm/universe',
  {
    schema: {
      tags: ['llm'],
      summary: 'Current in-memory LLM watchlist (from last suggest call)',
      security: [{ adminToken: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            includedSymbols: { type: 'array', items: { type: 'string' } },
            watchlistFile: { type: ['string', 'null'] },
            book: { type: 'string', enum: ['equity', 'options'] },
            sessionStartPayload: {
              type: 'object',
              properties: {
                instruments: { type: 'array', items: sessionInstrumentSchema },
              },
            },
            decisionIntervalMinutes: { type: 'integer' },
          },
        },
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    return {
      includedSymbols: [...llmAdvisor.getIncludedSymbols()],
      watchlistFile: llmAdvisor.getWatchlistFile(),
      book: llmAdvisor.getBook(),
      sessionStartPayload: llmAdvisor.getSessionStartPayload(),
      decisionIntervalMinutes: config.llm.decisionIntervalMinutes,
    };
  },
);

const llmDecisionLoopStatusSchema = {
  type: 'object',
  properties: {
    running: { type: 'boolean' },
    decisionIntervalMinutes: { type: 'integer' },
    currentIntervalMinutes: {
      type: 'integer',
      description: '1 while a trade is open; otherwise decisionIntervalMinutes (.env).',
    },
    includedSymbols: { type: 'array', items: { type: 'string' } },
    watchlistFile: { type: ['string', 'null'] },
    book: { type: 'string', enum: ['equity', 'options'] },
    instruments: { type: 'array', items: decisionInstrumentSchema },
    tuuid: {
      type: ['string', 'null'],
      description:
        'Trade id of the open trade (the first one while the rider holds two); null when flat.',
    },
  },
};

application.post(
  '/api/v1/llm/decisions/start',
  {
    schema: {
      tags: ['llm'],
      summary:
        'Start live options decision loop (rules decide BUY/HOLD/EXIT/SKIP and a BUY takes the top-ranked strike, with no AI model; flat cycles every LLM_DECISION_INTERVAL_MINUTES, an open position is reviewed every 5 minutes with its stop-loss order checked every 15 seconds; positions sold by 15:15 IST; store-only)',
      security: [{ adminToken: [] }],
      body: {
        type: 'object',
        properties: {
          indexes: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            items: { type: 'string', enum: ['NIFTY', 'BANKNIFTY', 'FINNIFTY'] },
          },
        },
      },
      response: { 200: llmDecisionLoopStatusSchema },
    },
  },
  async (request) => {
    await requireAdmin(request);
    try {
      const body = decisionIndexesBodySchema.parse(request.body ?? {});
      return await llmAdvisor.startDecisionLoop(body.indexes);
    } catch (error: unknown) {
      if (error instanceof ZodError) {
        throw Object.assign(new Error(error.issues.map((issue) => issue.message).join('; ')), {
          statusCode: 400,
        });
      }
      throw error;
    }
  },
);

const simulationTradeSchema = {
  type: 'object',
  properties: {
    tuuid: { type: ['string', 'null'] },
    symbol: { type: 'string' },
    buyAt: { type: 'string' },
    buyPrice: { type: ['number', 'null'] },
    exitAt: { type: ['string', 'null'] },
    sellPrice: { type: ['number', 'null'] },
    exitReason: { type: ['string', 'null'] },
    netPnlInr: { type: ['number', 'null'], description: 'After estimated charges.' },
  },
};

application.post(
  '/api/v1/llm/simulate/decisions/start',
  {
    schema: {
      tags: ['llm'],
      summary:
        'Replay a past trading day through the live options decision logic (outside market hours). The day is downloaded from Kite once into SIMULATION_DIR/<date>.json and reused; decisions are stored flagged as simulated. Approximations: fills at 1-minute closes, a modelled 0.25% option spread, and the nearest still-listed expiry for weeks whose contracts have expired. 409 while the live loop or another simulation runs.',
      security: [{ adminToken: [] }],
      body: {
        type: 'object',
        required: ['date'],
        properties: {
          date: {
            type: 'string',
            pattern: '^\\d{4}-\\d{2}-\\d{2}$',
            description: 'IST trading day, YYYY-MM-DD.',
          },
          indexes: {
            type: 'array',
            minItems: 1,
            maxItems: 3,
            items: { type: 'string', enum: ['NIFTY', 'BANKNIFTY', 'FINNIFTY'] },
          },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            simulationId: { type: 'string' },
            date: { type: 'string' },
            indexes: { type: 'array', items: { type: 'string' } },
            dataFile: { type: 'string' },
            recorded: {
              type: 'boolean',
              description:
                'True when the day was downloaded for this run; false when the saved file was reused.',
            },
            decisions: {
              type: 'object',
              properties: {
                BUY: { type: 'integer' },
                HOLD: { type: 'integer' },
                EXIT: { type: 'integer' },
                SKIP: { type: 'integer' },
              },
            },
            trades: { type: 'array', items: simulationTradeSchema },
            netPnlInr: { type: 'number' },
            dataGaps: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    try {
      const body = simulateDecisionsBodySchema.parse(request.body ?? {});
      return await simulator.run({ date: body.date, indexes: body.indexes });
    } catch (error: unknown) {
      if (error instanceof ZodError) {
        throw Object.assign(new Error(error.issues.map((issue) => issue.message).join('; ')), {
          statusCode: 400,
        });
      }
      throw error;
    }
  },
);

application.post(
  '/api/v1/llm/decisions/stop',
  {
    schema: {
      tags: ['llm'],
      summary: 'Stop the BUY/HOLD/EXIT decision loop',
      security: [{ adminToken: [] }],
      response: { 200: llmDecisionLoopStatusSchema },
    },
  },
  async (request) => {
    await requireAdmin(request);
    return llmAdvisor.stop();
  },
);

application.get(
  '/api/v1/llm/decisions',
  {
    schema: {
      tags: ['llm'],
      summary: 'LLM decision-loop status',
      security: [{ adminToken: [] }],
      response: { 200: llmDecisionLoopStatusSchema },
    },
  },
  async (request) => {
    await requireAdmin(request);
    return llmAdvisor.getDecisionLoopStatus();
  },
);

application.post(
  '/api/v1/llm/siren/test',
  {
    schema: {
      tags: ['llm'],
      summary: `Play the BUY siren (rising) or the EXIT siren (falling) ${SIREN_PLAYS} times on this Mac, at its current volume`,
      security: [{ adminToken: [] }],
      body: {
        type: 'object',
        required: ['kind'],
        properties: { kind: { type: 'string', enum: ['BUY', 'EXIT'] } },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            kind: { type: 'string' },
            played: { type: 'integer', description: `Plays heard, out of ${SIREN_PLAYS}.` },
          },
        },
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    if (!siren) {
      throw Object.assign(new Error('The siren is off (SIREN_ENABLED=false).'), {
        statusCode: 400,
      });
    }
    const { kind } = request.body as { kind: 'BUY' | 'EXIT' };
    return { kind, played: await siren.play(kind) };
  },
);

// Control endpoints are disabled for now.
// application.post('/api/v1/control/pause', async (request) => {
//   await requireAdmin(request);
//   control.pause('Paused by an authenticated operator.');
//   return tradingService.getReadiness();
// });

// application.post('/api/v1/control/resume', async (request) => {
//   await requireAdmin(request);
//   control.resume();
//   return tradingService.getReadiness();
// });

// application.post('/api/v1/runs/daily', async (request) => {
//   await requireAdmin(request);
//   return tradingService.runDailyCycle();
// });

application.post(
  '/trading/session-review',
  {
    schema: {
      tags: ['trading'],
      summary:
        'Review all stored trades and skips for a date range and suggest strategy changes (tracked date-wise in the strategy ledger). Does not change the decision loop.',
      security: [{ adminToken: [] }],
      body: {
        type: 'object',
        required: ['startDate', 'endDate'],
        properties: {
          startDate: { type: 'string' },
          endDate: { type: 'string' },
        },
      },
    },
  },
  async (request) => {
    await requireAdmin(request);
    const body = request.body as { startDate?: unknown; endDate?: unknown };
    if (typeof body?.startDate !== 'string' || typeof body?.endDate !== 'string') {
      throw Object.assign(new Error('startDate and endDate are required.'), { statusCode: 400 });
    }
    return reviewTradingSessions(body.startDate, body.endDate);
  },
);

application.addHook('onClose', async () => {
  llmAdvisor.stop();
  await sessionService.shutdown();
  await database.$disconnect();
});

async function main(): Promise<void> {
  application.log.info('Bootstrapping Kite broker and WebSocket before listen.');
  await sessionService.connectAtBoot();

  application.log.info(
    { provider: config.llmProvider, model: llmClient.getModel() },
    'Connecting LLM before listen.',
  );
  await llmClient.connect();
  application.log.info({ provider: config.llmProvider }, 'LLM connected and ready.');

  await application.listen({ host: '0.0.0.0', port: config.port });
  const docs = `http://localhost:${config.port}/docs`;
  application.log.info({ docs, terminal: `Server ready: ${docs}` }, 'Swagger UI available.');
}

main().catch((error: unknown) => {
  application.log.fatal(error, 'Unable to start trading bot.');
  process.exitCode = 1;
});
