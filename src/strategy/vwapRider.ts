import type { IndexOptionName } from '../instruments/kiteIndexUnderlyings.js';
import { atLevel } from './analystLevelExit.js';
import { istClock } from './clock.js';
import { TICK, type ChainQuote } from './contracts.js';
import type { OpenPosition } from './decisionEngine.js';
import type { OptionSide } from './indicators.js';
import type { StrategyParams } from './params.js';
import type { IndexReading } from './signals.js';

/**
 * VWAP rider: a second setup beside the bot's own entries, which never hold it back. At
 * `rider.checkMinute` it buys the side of VWAP the future is on (calls above, puts below), the
 * strike nearest `rider.targetPremium`, unless the biggest NIFTY stocks are moving the other way
 * (`rider.bigStocks`) or NIFTY already turned against that side here this month
 * (`rider.blockAtTurnLevels`, turnLevels.ts); after such a block it buys the other side once NIFTY
 * has turned here again. For its first `minHoldMinutes` only its stop-loss can sell it: the option
 * `stopLossPct` under its buy price, moved up when the index reaches the option wall (`wallExit`,
 * read again at every 5-minute review). After that it is sold at the first of: that stop-loss (also
 * raised by the profit lock once `lockFromInr` up), the future closing on the wrong side of VWAP at
 * a half-hour mark or an extra check (`extraExitChecks`: 15, 20 and 25 minutes after the buy), or
 * `squareOffMinute`. A second trade (`rider.secondTrade`) may follow at 12:00, only while the first
 * is still open and only on its side. In the 45-session replay of 2026-11-30 the bot held a trade in
 * 41 of 82 rallies and kept 15% of their points; with the rider, 50 and 29%.
 */

/** What the rider reads from an index: its futures price against today's futures VWAP. */
export type RiderReading = Pick<
  IndexReading,
  'index' | 'futuresPrice' | 'vwap' | 'coreDataOk' | 'score'
>;

export type RiderSkipReason =
  | 'rider-off'
  | 'not-check-time'
  | 'position-open'
  | 'rider-trade-done'
  | 'data-missing'
  | 'at-vwap'
  | 'signals-against'
  | 'first-trade-not-open'
  | 'other-side';

export type RiderEntryDecision =
  | { action: 'BUY'; index: IndexOptionName; side: OptionSide; reading: RiderReading }
  | { action: 'SKIP'; reason: RiderSkipReason };

export type RiderExitReason = 'square-off' | 'stale-position' | 'vwap-cross';

export type RiderExitCheck = { action: 'EXIT'; reason: RiderExitReason } | { action: 'HOLD' };

/**
 * The check runs on the cycle at `checkMinute`; a cycle that starts a few minutes late (the
 * 5-minute slot) still counts, so a delayed start does not skip the day.
 */
const CHECK_WINDOW_MINUTES = 5;

function atCheckTime(now: Date, checkMinute: number): boolean {
  const { minute } = istClock(now);
  return minute >= checkMinute && minute < checkMinute + CHECK_WINDOW_MINUTES;
}

/**
 * Whether the rider runs, from `RIDER_ENABLED` and `RIDER_LIVE`: it is off unless asked for, and in
 * live trading it also needs `RIDER_LIVE`, so turning it on for paper trading cannot reach live
 * decisions by accident. Missing settings count as off. `blocked`: asked for but kept off by live
 * mode.
 */
export function riderSwitch(
  settings: { enabled?: boolean; live?: boolean } | undefined,
  tradingMode: string | undefined,
): { enabled: boolean; blocked: boolean } {
  const requested = settings?.enabled === true;
  const allowed = tradingMode === 'paper' || settings?.live === true;
  return { enabled: requested && allowed, blocked: requested && !allowed };
}

/** The side of VWAP the future is on; null when either is unknown or they are equal. */
export function vwapSide(reading: RiderReading): OptionSide | null {
  const { futuresPrice, vwap } = reading;
  if (futuresPrice === null || vwap === null) {
    return null;
  }
  return futuresPrice > vwap ? 'CE' : futuresPrice < vwap ? 'PE' : null;
}

/** True when the 8 market signals point against `side` (a negative score for calls). */
export function signalsAgainst(reading: Pick<RiderReading, 'score'>, side: OptionSide): boolean {
  return side === 'CE' ? reading.score < 0 : reading.score > 0;
}

/**
 * How much of the biggest NIFTY stocks moved the trade's way, in % of their index weight to one
 * decimal: up for a call, down for a put. `moves` is each stock's change in %; a stock that could
 * not be read is not in it. null when the rule is off or fewer than `bigStocks.minStocks` were read.
 */
export function bigStocksShare(
  side: OptionSide,
  moves: Readonly<Record<string, number>>,
  params: StrategyParams,
): number | null {
  const rule = params.rider.bigStocks;
  if (rule === null) {
    return null;
  }
  let read = 0;
  let total = 0;
  let along = 0;
  for (const [symbol, weight] of Object.entries(rule.weights)) {
    const move = moves[symbol];
    if (move === undefined) {
      continue;
    }
    read += 1;
    total += weight;
    along += (side === 'CE' ? move > 0 : move < 0) ? weight : 0;
  }
  return read >= rule.minStocks && total > 0 ? Number(((along / total) * 100).toFixed(1)) : null;
}

/** True when too few of the biggest stocks moved the trade's way: no rider trade. */
export function bigStocksAgainst(sharePct: number, params: StrategyParams): boolean {
  const rule = params.rider.bigStocks;
  return rule !== null && sharePct < rule.minSharePct;
}

/** Why a rider buy counts as a strong day. */
export type RiderStrongDayReason = 'vix-up' | 'big-gap';

/**
 * Why a rider buy is a strong day, empty when it is not: India VIX up `strongDayVixRisePct` or
 * more since yesterday's close, and/or NIFTY opened `strongDayGapPct` or more away from yesterday's
 * close (either way); never when the 8 market signals point against the side.
 */
export function riderStrongDayReasons(
  input: { vixPct: number | null; gapPct?: number | null; side: OptionSide; score: number },
  params: StrategyParams,
): RiderStrongDayReason[] {
  if (signalsAgainst({ score: input.score }, input.side)) {
    return [];
  }
  const { strongDayVixRisePct: rise, strongDayGapPct: gap } = params.rider;
  const reasons: RiderStrongDayReason[] = [];
  if (rise > 0 && input.vixPct !== null && input.vixPct >= rise) {
    reasons.push('vix-up');
  }
  const gapPct = input.gapPct ?? null;
  if (gap > 0 && gapPct !== null && Math.abs(gapPct) >= gap) {
    reasons.push('big-gap');
  }
  return reasons;
}

/**
 * Strong day for a rider buy (`riderStrongDayReasons`): it is bought with `strongDayLots` lots
 * and is not sold on the VWAP check.
 */
export function isRiderStrongDay(
  input: { vixPct: number | null; gapPct?: number | null; side: OptionSide; score: number },
  params: StrategyParams,
): boolean {
  return riderStrongDayReasons(input, params).length > 0;
}

/** Lots for a rider buy: `strongDayLots` on a strong day, otherwise 1. */
export function riderLots(strongDay: boolean, params: StrategyParams): number {
  return strongDay ? Math.max(1, Math.round(params.rider.strongDayLots)) : 1;
}

/**
 * No rider trade open at its check time: BUY the first index (in the order given) whose future is
 * clearly on one side of VWAP and, with `skipWhenSignalsAgainst`, whose 8 market signals do not
 * point against that side; otherwise SKIP with the reason.
 */
export function decideRiderEntry(
  input: {
    now: Date;
    readings: readonly RiderReading[];
    /** True while a trade of the rider is open. A bot trade does not hold it back. */
    riderTradeOpen: boolean;
    riderTradesToday: number;
  },
  params: StrategyParams,
): RiderEntryDecision {
  const { rider } = params;
  if (!rider.enabled) {
    return { action: 'SKIP', reason: 'rider-off' };
  }
  if (!atCheckTime(input.now, rider.checkMinute)) {
    return { action: 'SKIP', reason: 'not-check-time' };
  }
  if (input.riderTradeOpen) {
    return { action: 'SKIP', reason: 'position-open' };
  }
  if (input.riderTradesToday >= rider.maxTradesPerDay) {
    return { action: 'SKIP', reason: 'rider-trade-done' };
  }
  return pickRiderSide(input.readings, params);
}

/**
 * The rider's second trade (`rider.secondTrade`): at its check time it follows the same side rules
 * as the first, but only while that one is still open, and only on its index and side. An open bot
 * trade makes no difference.
 */
export function decideSecondRiderEntry(
  input: {
    now: Date;
    readings: readonly RiderReading[];
    openTrades: readonly Pick<OpenPosition, 'setup' | 'index' | 'side'>[];
    riderTradesToday: number;
  },
  params: StrategyParams,
): RiderEntryDecision {
  const { rider } = params;
  if (!rider.enabled || rider.secondTrade === null) {
    return { action: 'SKIP', reason: 'rider-off' };
  }
  if (!atCheckTime(input.now, rider.secondTrade.checkMinute)) {
    return { action: 'SKIP', reason: 'not-check-time' };
  }
  if (input.riderTradesToday > rider.maxTradesPerDay) {
    return { action: 'SKIP', reason: 'rider-trade-done' };
  }
  const [first, ...others] = input.openTrades.filter((trade) => trade.setup === 'vwap-rider');
  if (!first || others.length > 0) {
    return { action: 'SKIP', reason: 'first-trade-not-open' };
  }
  const readings = input.readings.filter((reading) => reading.index === first.index);
  const decision = pickRiderSide(readings, params);
  return decision.action === 'BUY' && decision.side !== first.side
    ? { action: 'SKIP', reason: 'other-side' }
    : decision;
}

/** The settings the second trade is bought with: its own check time and option price. */
export function secondTradeParams(params: StrategyParams): StrategyParams {
  return { ...params, rider: { ...params.rider, ...params.rider.secondTrade } };
}

/** The first index whose future is clearly on one side of VWAP, with the signals not against it. */
function pickRiderSide(
  readings: readonly RiderReading[],
  params: StrategyParams,
): RiderEntryDecision {
  const usable = readings.filter(
    (reading) => reading.coreDataOk && reading.futuresPrice !== null && reading.vwap !== null,
  );
  if (usable.length === 0) {
    return { action: 'SKIP', reason: 'data-missing' };
  }
  let against = false;
  for (const reading of usable) {
    const side = vwapSide(reading);
    if (!side) {
      continue;
    }
    if (params.rider.skipWhenSignalsAgainst && signalsAgainst(reading, side)) {
      against = true;
      continue;
    }
    return { action: 'BUY', index: reading.index, side, reading };
  }
  return { action: 'SKIP', reason: against ? 'signals-against' : 'at-vwap' };
}

/** The rider's stop on the option price, a tick-rounded `stopLossPct` under the buy price. */
export function riderPremiumStop(entryPrice: number, params: StrategyParams): number {
  const raw = entryPrice * (1 - params.rider.stopLossPct / 100);
  return Number((Math.floor(raw / TICK + 1e-9) * TICK).toFixed(2));
}

/**
 * The option wall ahead of a rider trade: the call wall for a call, the put wall for a put.
 * `spot` is the index at the buy. null when the wall is unknown, when the index was already at it
 * or past it at the buy, or when `wallExit` is off.
 */
export function riderWallTarget(
  input: {
    side: OptionSide;
    spot: number | null;
    callWall: number | null;
    putWall: number | null;
  },
  params: StrategyParams,
): number | null {
  const rule = params.rider.wallExit;
  const wall = input.side === 'CE' ? input.callWall : input.putWall;
  if (rule === null || wall === null || input.spot === null) {
    return null;
  }
  return atLevel(wall, input.side, input.spot, rule) ? null : wall;
}

/**
 * The option wall of an open rider trade at a 5-minute review. Open interest moves during the
 * day, so the wall is read again each time and its level moves with it. The last wall stays
 * when the new one cannot be trusted: no wall in the data, or a strike without open interest (its
 * quote is missing, and it could be the biggest).
 */
export function riderWallNow(
  position: { side: OptionSide; entrySpot: number | null; wallTarget?: number | null },
  market: {
    callWall: number | null;
    putWall: number | null;
    chain: readonly Pick<ChainQuote, 'side' | 'oi'>[];
  },
  params: StrategyParams,
): number | null {
  const wall = position.side === 'CE' ? market.callWall : market.putWall;
  const strikes = market.chain.filter((row) => row.side === position.side);
  if (wall === null || strikes.length === 0 || strikes.some((row) => !(row.oi > 0))) {
    return position.wallTarget ?? null;
  }
  return riderWallTarget({ ...market, side: position.side, spot: position.entrySpot }, params);
}

/** True once the index has come within `wallExit.nearPct` of the trade's option wall. */
export function riderWallReached(
  position: { side: OptionSide; wallTarget?: number | null },
  spot: number | null,
  params: StrategyParams,
): boolean {
  const rule = params.rider.wallExit;
  return (
    rule !== null &&
    typeof position.wallTarget === 'number' &&
    spot !== null &&
    atLevel(position.wallTarget, position.side, spot, rule)
  );
}

/** When a rider trade's minimum hold ends; null when the hold is off. */
export function riderHoldEndsAt(enteredAt: Date, params: StrategyParams): Date | null {
  const minutes = params.rider.minHoldMinutes;
  return minutes > 0 ? new Date(enteredAt.getTime() + minutes * 60_000) : null;
}

/** True while a rider trade is inside its minimum hold, when only its stop-loss can sell it. */
export function inRiderMinHold(
  position: { enteredAt: Date },
  now: Date,
  params: StrategyParams,
): boolean {
  const endsAt = riderHoldEndsAt(position.enteredAt, params);
  return endsAt !== null && now.getTime() < endsAt.getTime();
}

/** The minutes of the day (IST) of a trade's extra VWAP checks (`extraExitChecks`). */
export function riderExtraChecks(enteredAt: Date, params: StrategyParams): number[] {
  // Counted from the 5-minute cycle that bought it, which may have run a few minutes late.
  const cycle = Math.floor(istClock(enteredAt).minute / CHECK_WINDOW_MINUTES);
  return params.rider.extraExitChecks.map((minutes) => cycle * CHECK_WINDOW_MINUTES + minutes);
}

/** The contract whose ask is nearest `targetPremium`; ties go to the cheaper one. */
export function nearestToTargetPremium<T extends { ask: number | null }>(
  contracts: readonly T[],
  params: StrategyParams,
): T | null {
  let best: T | null = null;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const contract of contracts) {
    if (contract.ask === null || !(contract.ask > 0)) {
      continue;
    }
    const gap = Math.abs(contract.ask - params.rider.targetPremium);
    if (gap < bestGap || (gap === bestGap && best !== null && contract.ask < best.ask!)) {
      best = contract;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * Open rider trade, checked in order: stale position, square-off, the minimum hold (nothing else
 * is checked until it ends), then (at a half-hour mark or an extra check after the buy) the future
 * closing on the wrong side of VWAP, except for a strong-day trade. The stop on the option price is the
 * stop-loss order (`riderPremiumStop` from the buy on, moved up at the option wall), not here.
 */
export function checkRiderExit(
  input: {
    now: Date;
    position: { side: OptionSide; enteredAt: Date; riderStrongDay?: boolean };
    reading: RiderReading | null;
  },
  params: StrategyParams,
): RiderExitCheck {
  const { rider } = params;
  const clock = istClock(input.now);
  const entered = istClock(input.position.enteredAt);
  if (entered.ymd < clock.ymd) {
    return { action: 'EXIT', reason: 'stale-position' };
  }
  if (clock.minute >= rider.squareOffMinute) {
    return { action: 'EXIT', reason: 'square-off' };
  }
  // The hold is counted in clock minutes here: the 10:15 review can start a few milliseconds short
  // of 15 minutes after a 10:00 buy, and it must not miss its check.
  const heldMinutes = clock.minute - entered.minute;
  if (heldMinutes < rider.minHoldMinutes || input.position.riderStrongDay) {
    return { action: 'HOLD' };
  }
  const atMark =
    rider.exitCheckMinutes.includes(clock.minute % 60) ||
    riderExtraChecks(input.position.enteredAt, params).includes(clock.minute);
  if (atMark && heldMinutes > 0 && input.reading) {
    const side = vwapSide(input.reading);
    if (side !== null && side !== input.position.side) {
      return { action: 'EXIT', reason: 'vwap-cross' };
    }
  }
  return { action: 'HOLD' };
}
