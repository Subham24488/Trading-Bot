import { readFileSync } from 'node:fs';

import { z } from 'zod';

import type { IndexOptionName } from '../instruments/kiteIndexUnderlyings.js';
import type { ChainQuote } from './contracts.js';
import type { GateId } from './decisionEngine.js';
import type { CandlePatternName, OptionSide } from './indicators.js';
import type { StrategyParams } from './params.js';
import type { IndexReading } from './signals.js';

/*
 * Zone reversals. While the 15-minute trend is flat (a sideways market) the bot's own entry has
 * no side and skips. This rule then looks for a turn at a zone:
 * - a put when the index is at a resistance zone and the last 5-minute candle turns down;
 * - a call when the index is at a support zone and the last 5-minute candle turns up.
 *
 * Zones come from two places:
 * - last week's major levels from the weekend analyst lists (data/analyst-levels.json);
 * - today's biggest open-interest build-up: the call strike at or above the price is resistance,
 *   the put strike at or below it is support.
 *
 * The contract, stop-loss, profit lock and exits are the bot's own.
 */

/** One week's major levels from the weekend analyst lists, each a [low, high] range. */
export type WeekLevels = {
  source: string;
  resistance: Array<[number, number]>;
  support: Array<[number, number]>;
};

/** Analyst levels by the Monday (YYYY-MM-DD) of the week they are for. */
export type AnalystLevels = Record<string, WeekLevels>;

const levelRange = z
  .tuple([z.number().positive(), z.number().positive()])
  .refine(([low, high]) => low <= high, 'A level range is written [low, high].');

const analystLevelsSchema = z.record(
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Each week is keyed by its Monday, YYYY-MM-DD.'),
  z.object({
    source: z.string(),
    resistance: z.array(levelRange),
    support: z.array(levelRange),
  }),
);

/** Reads the analyst levels file; throws when it is missing or not in the expected shape. */
export function readAnalystLevels(path: string): AnalystLevels {
  return analystLevelsSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** The Monday (YYYY-MM-DD) of the week a date falls in. */
export function weekMonday(ymd: string): string {
  const date = new Date(`${ymd}T00:00:00Z`);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(date.getTime() - daysSinceMonday * 86_400_000).toISOString().slice(0, 10);
}

export type Zone = {
  /** At resistance a put may be bought; at support a call. */
  kind: 'support' | 'resistance';
  low: number;
  high: number;
  /** `analyst`: last week's lists. `open-interest`: today's biggest build-up at one strike. */
  from: 'analyst' | 'open-interest';
};

/** Last week's analyst zones, or none when the file has no entry for the week. */
export function analystZones(week: WeekLevels | null): Zone[] {
  if (!week) {
    return [];
  }
  return [
    ...week.resistance.map(([low, high]): Zone => ({
      kind: 'resistance',
      low,
      high,
      from: 'analyst',
    })),
    ...week.support.map(([low, high]): Zone => ({ kind: 'support', low, high, from: 'analyst' })),
  ];
}

/**
 * Today's biggest open-interest build-up: the call strike with the largest rise in open interest
 * at or above the price is resistance; the put strike with the largest rise at or below it is
 * support. `slackPoints` lets a strike just past the price count.
 */
export function openInterestZones(input: {
  chain: readonly ChainQuote[];
  index: IndexOptionName;
  spot: number;
  slackPoints: number;
}): Zone[] {
  const built = input.chain.filter(
    (row) => row.index === input.index && (row.oiChangeToday ?? 0) > 0,
  );
  const biggest = (rows: readonly ChainQuote[]): ChainQuote | null =>
    rows.reduce<ChainQuote | null>(
      (best, row) =>
        best !== null && (best.oiChangeToday ?? 0) >= (row.oiChangeToday ?? 0) ? best : row,
      null,
    );
  const call = biggest(
    built.filter((row) => row.side === 'CE' && row.strike >= input.spot - input.slackPoints),
  );
  const put = biggest(
    built.filter((row) => row.side === 'PE' && row.strike <= input.spot + input.slackPoints),
  );
  const zones: Zone[] = [];
  if (call) {
    zones.push({ kind: 'resistance', low: call.strike, high: call.strike, from: 'open-interest' });
  }
  if (put) {
    zones.push({ kind: 'support', low: put.strike, high: put.strike, from: 'open-interest' });
  }
  return zones;
}

export type ZoneSkipReason =
  /** `zoneReversal` is null. */
  | 'off'
  /** The bot skipped for another reason too (time window, daily limits, cooldown, data). */
  | 'bot-blocked'
  /** The 15-minute trend is up, down or unknown: the bot's own rules apply. */
  | 'trend-not-flat'
  | 'not-at-zone'
  /** At a support and a resistance zone at once: no side. */
  | 'at-both'
  /** At a zone, but the last 5-minute candle did not turn away from it. */
  | 'no-turn-candle';

export type ZoneDecision =
  | { action: 'BUY'; side: OptionSide; zone: Zone; pattern: CandlePatternName }
  | { action: 'SKIP'; reason: ZoneSkipReason; zones: Zone[] };

/**
 * Runs after the bot's own entry skipped. It looks for a zone trade only when the bot's single
 * reason was a flat 15-minute trend, so time windows, daily limits and the cooldown still apply.
 */
export function decideZoneEntry(
  input: {
    reading: IndexReading;
    /** Gates that blocked the bot's own entry. */
    botBlockedBy: readonly GateId[];
    spot: number | null;
    chain: readonly ChainQuote[];
    week: WeekLevels | null;
  },
  params: StrategyParams,
): ZoneDecision {
  const skip = (reason: ZoneSkipReason, zones: Zone[] = []): ZoneDecision => ({
    action: 'SKIP',
    reason,
    zones,
  });
  const rule = params.zoneReversal;
  if (rule === null) {
    return skip('off');
  }
  if (input.botBlockedBy.length !== 1 || input.botBlockedBy[0] !== 'no-clear-trend') {
    return skip('bot-blocked');
  }
  const chart = input.reading.chart;
  const spot = input.spot;
  if (!chart || chart.higherTrend !== 'flat' || spot === null) {
    return skip('trend-not-flat');
  }
  const slackPoints = (spot * rule.nearPct) / 100;
  const zones = [
    ...analystZones(input.week),
    ...openInterestZones({ chain: input.chain, index: input.reading.index, spot, slackPoints }),
  ];
  const atZone = zones.filter(
    (zone) => spot >= zone.low - slackPoints && spot <= zone.high + slackPoints,
  );
  const atResistance = atZone.filter((zone) => zone.kind === 'resistance');
  const atSupport = atZone.filter((zone) => zone.kind === 'support');
  if (atZone.length === 0) {
    return skip('not-at-zone');
  }
  if (atResistance.length > 0 && atSupport.length > 0) {
    return skip('at-both', atZone);
  }
  const side: OptionSide = atResistance.length > 0 ? 'PE' : 'CE';
  if (chart.candle.side !== side) {
    return skip('no-turn-candle', atZone);
  }
  return { action: 'BUY', side, zone: atZone[0]!, pattern: chart.candle.pattern };
}
