import type { IntradayBar } from '../universe/types.js';
import { istClock } from './clock.js';
import type { OptionSide } from './indicators.js';
import type { TurnLevelParams } from './params.js';

/*
 * Levels where NIFTY already turned this month (`turnLevels` in params.ts). It turned down at a
 * high when it had risen `approachPct` to it and then fell `awayPct` before it was above that high
 * again; it turned up at a low the other way round. Where it did so `minTurns` times within
 * `nearPoints` of the price, it may do so again:
 * - the VWAP rider buys no call at such highs and no put at such lows (`rider.blockAtTurnLevels`);
 * - once NIFTY has turned there again and moved `reversalPoints` away, the side of that turn is
 *   bought: by the rider after such a block, by the bot at every such level (`botReversals`).
 */

/** A price where NIFTY turned: a high it fell from, or a low it rose from. */
export type TurnLevel = { kind: 'high' | 'low'; price: number };

/** NIFTY stood where it had turned before; `side` is bought once it has turned there again. */
export type WaitingReversal = {
  side: OptionSide;
  /** NIFTY when it stood there, and the minute of the day (IST). */
  from: number;
  minute: number;
  /** The levels near it. */
  turns: number[];
  /** Rider only: its 12:00 trade was held back there, so the reversal is bought like that one. */
  second?: true | undefined;
};

/** A day with fewer 1-minute candles is a special session (Diwali evening) and is left out. */
const MIN_DAY_BARS = 300;

/**
 * This month's levels from the days before `todayYmd`. `bars` are finished 1-minute candles, oldest
 * first; those from before the month and of today only tell how NIFTY came to a level and left it.
 */
export function findTurnLevels(
  bars: readonly IntradayBar[],
  todayYmd: string,
  rule: TurnLevelParams,
): TurnLevel[] {
  const dated = bars.map((bar) => ({
    day: istClock(new Date(bar.t)).ymd,
    high: bar.h,
    low: bar.l,
  }));
  const barsPerDay = new Map<string, number>();
  for (const { day } of dated) {
    barsPerDay.set(day, (barsPerDay.get(day) ?? 0) + 1);
  }
  const used = dated.filter(
    ({ day }) => day === todayYmd || (barsPerDay.get(day) ?? 0) >= MIN_DAY_BARS,
  );
  const month = todayYmd.slice(0, 7);
  return (['high', 'low'] as const).flatMap((kind) => {
    // Upside down a low is a high, so one search finds both.
    const candles = used.map(({ high, low }) =>
      kind === 'high' ? { top: high, bottom: low } : { top: -low, bottom: -high },
    );
    return used.flatMap(({ day }, at): TurnLevel[] => {
      if (day >= todayYmd || !day.startsWith(month)) {
        return [];
      }
      const price = Math.abs(candles[at]!.top);
      const turned =
        fellAway(candles, at, -1, (price * rule.approachPct) / 100) &&
        fellAway(candles, at, 1, (price * rule.awayPct) / 100);
      return turned ? [{ kind, price }] : [];
    });
  });
}

/**
 * True when the price was `points` under the top of candle `at` before another candle passed that
 * top, reading back (`step` −1) or on (1) from it. Of equal tops only the first counts.
 */
function fellAway(
  candles: readonly { top: number; bottom: number }[],
  at: number,
  step: -1 | 1,
  points: number,
): boolean {
  const { top } = candles[at]!;
  for (let next = at + step; candles[next]; next += step) {
    const candle = candles[next]!;
    if (candle.top > top || (step === -1 && candle.top === top)) {
      return false;
    }
    if (top - candle.bottom >= points) {
      return true;
    }
  }
  return false;
}

/**
 * The turn to wait for when NIFTY (`spot`) stands where it already turned against `side` often
 * enough: down for a call, up for a put. null anywhere else.
 */
export function turnAgainst(
  levels: readonly TurnLevel[],
  side: OptionSide,
  spot: number,
  minute: number,
  rule: TurnLevelParams,
): WaitingReversal | null {
  const kind = side === 'CE' ? 'high' : 'low';
  const turns = levels
    .filter((level) => level.kind === kind && points(level.price, spot) <= rule.nearPoints)
    .map((level) => level.price);
  return turns.length >= rule.minTurns
    ? { side: side === 'CE' ? 'PE' : 'CE', from: spot, minute, turns }
    : null;
}

/** True once NIFTY has moved `reversalPoints` the way waited for, inside `reversalMinutes`. */
export function reversalDue(
  waiting: WaitingReversal,
  spot: number,
  minute: number,
  rule: TurnLevelParams,
): boolean {
  const waited = minute - waiting.minute;
  const rightWay = waiting.side === 'CE' ? spot > waiting.from : spot < waiting.from;
  return (
    waited > 0 &&
    waited <= rule.reversalMinutes &&
    rightWay &&
    points(spot, waiting.from) >= rule.reversalPoints
  );
}

/** Points between two prices, to the paisa: 50 points are not read as 49.9999. */
function points(left: number, right: number): number {
  return Number(Math.abs(left - right).toFixed(2));
}
