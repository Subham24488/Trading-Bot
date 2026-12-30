import { z } from 'zod';

import { EXIT_REASONS, TRADE_SETUPS } from './decisionEngine.js';

export const SNAPSHOT_SCHEMA = 'rules-v1';

const nullableNumber = z.number().nullable();
const sideSchema = z.enum(['CE', 'PE']);
const voteSchema = z.union([z.literal(-1), z.literal(0), z.literal(1)]);

/** The chart reading behind a decision (chart.ts); absent on rows from before it existed. */
const chartSchema = z.object({
  atr: z.number(),
  structure: z.enum(['up', 'down', 'unclear']),
  higherTrend: z.enum(['up', 'down', 'flat']).nullable(),
  burstAtr: nullableNumber,
  candle: z.object({
    pattern: z.string(),
    confirms: sideSchema.nullable(),
    closeLocation: z.number(),
    rangeAtr: z.number(),
    volumeRatio: nullableNumber,
  }),
  support: nullableNumber,
  resistance: nullableNumber,
  /** Distance from VWAP or the 21-bar average, in ATRs (pullback entries). */
  valueGapAtr: nullableNumber.optional(),
  /** The last finished 15-minute candle; absent on rows from before 2026-11-23. */
  fifteenMinuteCandle: z
    .object({ pattern: z.string(), side: sideSchema.nullable() })
    .nullable()
    .optional(),
});

/** Stop, target and money at risk for the contract bought (contracts.ts `ContractPlan`). */
const entryPlanSchema = z.object({
  stopSpot: z.number(),
  targetSpot: z.number(),
  targetKind: z.string(),
  riskPoints: z.number(),
  rewardPoints: z.number(),
  rewardToRisk: z.number(),
  rewardPerUnit: z.number(),
  riskPerUnit: z.number(),
  premiumStop: z.number(),
  lockPrice: z.number(),
  maxLossInr: z.number(),
  lockedProfitInr: z.number(),
  targetPrice: nullableNumber.optional(),
  targetProfitInr: nullableNumber.optional(),
});

/** A turn waited for where NIFTY had turned before (turnLevels.ts `WaitingReversal`). */
const waitingReversalSchema = z.object({
  side: sideSchema,
  from: z.number(),
  minute: z.number(),
  turns: z.array(z.number()),
  second: z.literal(true).optional(),
});

/**
 * Structured market snapshot stored with every rules-based decision (`marketSnapshot` column).
 * The decision loop writes it; the session review reads it back.
 */
export const decisionSnapshotSchema = z.object({
  schema: z.literal(SNAPSHOT_SCHEMA),
  paramsVersion: z.string(),
  tunables: z.record(z.string(), z.number()),
  trigger: z.enum(['cycle', 'monitor', 'startup']),
  asOfIst: z.string(),
  spots: z.record(z.string(), z.number()),
  readings: z.array(
    z.object({
      index: z.string(),
      score: z.number(),
      votes: z.record(z.string(), voteSchema),
      rsi: nullableNumber,
      futuresPrice: nullableNumber,
      vwap: nullableNumber,
      callWall: nullableNumber,
      putWall: nullableNumber,
      pcr: nullableNumber,
      expiryToday: z.boolean(),
      /** The index's 20-day average close; absent on rows from before the filter existed. */
      dayAverage: nullableNumber.optional(),
      chart: chartSchema.nullable().optional(),
      /** Today's trend day (trendDay.ts); absent on rows from before trend days existed. */
      trendDay: z
        .object({ side: sideSchema, flaggedAtMinute: z.number(), reasons: z.array(z.string()) })
        .nullable()
        .optional(),
      /** The trend-day breakout a trade in its direction could enter on. */
      entryTrigger: z
        .object({
          kind: z.enum(['breakout']),
          level: z.number(),
          name: z.string(),
          reason: z.string(),
        })
        .nullable()
        .optional(),
    }),
  ),
  market: z.object({
    vixPct: nullableNumber,
    usdInrPct: nullableNumber,
    crudePct: nullableNumber,
    gapPct: nullableNumber,
    advancersPct: nullableNumber,
    headlineTone: z.number(),
  }),
  news: z.record(z.string(), z.enum(['none', 'elevated', 'high'])),
  headlines: z.array(z.string()),
  blockedBy: z.array(z.string()),
  leaning: z
    .object({
      index: z.string(),
      side: sideSchema,
      score: z.number(),
      symbol: z.string().nullable(),
      premium: nullableNumber,
      delta: nullableNumber,
    })
    .nullable(),
  entry: z
    .object({
      index: z.string(),
      side: sideSchema,
      score: z.number(),
      chosen: z.string(),
      /** `llm` and `fallback` are on rows from when the AI assistant picked the strike. */
      pickedBy: z.enum(['top-ranked', 'only-candidate', 'llm', 'fallback']),
      pickerNote: z.string(),
      candidates: z.array(
        z.object({
          symbol: z.string(),
          strike: z.number(),
          ask: z.number(),
          spreadPct: z.number(),
          delta: z.number(),
          ivToHv: nullableNumber,
          rank: z.number(),
        }),
      ),
      plan: entryPlanSchema.optional(),
      /** The rules that bought it; absent on the bot's own rows from before the VWAP rider. */
      setup: z.enum(TRADE_SETUPS).optional(),
      /** VWAP rider BUY on a strong day (VIX up or a big gap, signals not against): no VWAP exit. */
      riderStrongDay: z.boolean().optional(),
      /** VWAP rider BUY: lots bought (`rider.strongDayLots` on a strong day). */
      lots: z.number().int().positive().optional(),
      /** Zone reversal BUY (zoneReversal.ts): the zone and the candle that turned at it. */
      zone: z
        .object({
          kind: z.enum(['support', 'resistance']),
          low: z.number(),
          high: z.number(),
          from: z.enum(['analyst', 'open-interest']),
          pattern: z.string(),
        })
        .optional(),
      /** Bot BUY (analystLevelExit.ts): the analyst zone ahead, where the trade is sold. */
      levelTarget: z
        .object({
          kind: z.enum(['support', 'resistance']),
          low: z.number(),
          high: z.number(),
          price: z.number(),
        })
        .optional(),
      /** VWAP rider BUY: the option wall (a strike) ahead at the buy. */
      wallTarget: z.number().optional(),
      /** VWAP rider BUY: % of NIFTY's biggest stocks (by weight) that had moved the trade's way. */
      bigStocksPct: z.number().optional(),
      /** Reversal BUY, the rider's or the bot's: the turn it had waited for. */
      reversal: waitingReversalSchema.optional(),
    })
    .optional(),
  position: z
    .object({
      symbol: z.string(),
      index: z.string(),
      side: sideSchema,
      strike: nullableNumber,
      expiry: z.string().nullable(),
      lotSize: nullableNumber,
      entryPrice: z.number(),
      enteredAt: z.string(),
      heldMinutes: z.number(),
      lastPrice: nullableNumber,
      pnlPct: nullableNumber,
      netPnlInr: nullableNumber,
      peakPrice: z.number(),
      troughPrice: z.number(),
      entryDelta: nullableNumber,
      /** Current (trailed) chart stop on the index and the planned premium stop. */
      stopSpot: nullableNumber.optional(),
      premiumStop: nullableNumber.optional(),
      /** Current ratcheting profit-lock price; null until buy + ₹10 is reached. */
      profitLockPrice: nullableNumber.optional(),
      /** The rules that bought it and sell it; absent means the bot's own. */
      setup: z.enum(TRADE_SETUPS).optional(),
      /** VWAP rider trade bought on a strong day: no VWAP exit. */
      riderStrongDay: z.boolean().optional(),
      /** VWAP rider trade: the option wall at this review; null without one. */
      wallTarget: nullableNumber.optional(),
      /** VWAP rider trade: the stop-loss set at the option wall, once the index has reached it. */
      wallStop: z.number().optional(),
    })
    .optional(),
  exit: z
    .object({
      reason: z.enum(EXIT_REASONS),
      /**
       * `stop-order`: the stop-loss order's fill. `square-off-candle`: a position left open
       * overnight, priced at its own day's 3:15 PM.
       */
      priceSource: z.enum(['bid', 'last-trade', 'last-known', 'square-off-candle', 'stop-order']),
    })
    .optional(),
  fees: z.object({ totalInr: z.number(), lotSize: z.number() }).optional(),
  /** The turns the rider and the bot wait for, so a restart keeps them; absent without any. */
  waitingReversals: z
    .object({ rider: waitingReversalSchema.nullable(), bot: waitingReversalSchema.nullable() })
    .optional(),
  dataGaps: z.array(z.string()),
});

export type DecisionSnapshot = z.infer<typeof decisionSnapshotSchema>;

/** The rules-v1 snapshot, or null for legacy (LLM-era) rows and anything malformed. */
export function parseDecisionSnapshot(value: unknown): DecisionSnapshot | null {
  const parsed = decisionSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
