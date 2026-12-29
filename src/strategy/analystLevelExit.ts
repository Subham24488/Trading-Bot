import type { OptionSide } from './indicators.js';
import { analystZones, type WeekLevels } from './zoneReversal.js';

/**
 * Selling a bot trade at the analyst levels (see docs/zone-reversal.md). At the buy, the bot
 * notes the nearest analyst zone ahead of the price: the next zone above for a call, the next
 * zone below for a put. The trade is sold once the index comes within `nearPct` of that zone,
 * where moves often stall. VWAP rider trades are never sold at analyst zones; their stop-loss
 * moves up at the option wall instead (`rider.wallExit`, vwapRider.ts).
 */
export type LevelTarget = {
  kind: 'support' | 'resistance';
  low: number;
  high: number;
  /** The zone edge the index meets first: the low edge for a call, the high edge for a put. */
  price: number;
};

export type LevelExitRule = { nearPct: number };

/** True once `spot` is within `nearPct` of `price` on the trade's side (or past it). */
export function atLevel(
  price: number,
  side: OptionSide,
  spot: number,
  rule: LevelExitRule,
): boolean {
  const slack = (price * rule.nearPct) / 100;
  return side === 'CE' ? spot >= price - slack : spot <= price + slack;
}

/**
 * The nearest analyst zone ahead of `spot` that the index has not reached yet; null when there
 * is none (no levels for the week, or every zone is behind the price).
 */
export function analystLevelTarget(
  input: { side: OptionSide; spot: number | null; week: WeekLevels | null },
  rule: LevelExitRule,
): LevelTarget | null {
  const { side, spot } = input;
  if (spot === null) {
    return null;
  }
  // Not reached yet means ahead of the price: above it for a call, below it for a put.
  const ahead = analystZones(input.week)
    .map((zone): LevelTarget => ({
      kind: zone.kind,
      low: zone.low,
      high: zone.high,
      price: side === 'CE' ? zone.low : zone.high,
    }))
    .filter((target) => !atLevel(target.price, side, spot, rule))
    .sort((a, b) => (side === 'CE' ? a.price - b.price : b.price - a.price));
  return ahead[0] ?? null;
}

/** True once the index has reached the trade's analyst level (within `nearPct`). */
export function analystLevelReached(
  target: LevelTarget,
  side: OptionSide,
  spot: number | null,
  rule: LevelExitRule,
): boolean {
  return spot !== null && atLevel(target.price, side, spot, rule);
}

/** The index price at which the trade is sold: `nearPct` short of the level. */
export function levelSellSpot(
  target: Pick<LevelTarget, 'price'>,
  side: OptionSide,
  rule: LevelExitRule,
): number {
  const slack = (target.price * rule.nearPct) / 100;
  return side === 'CE' ? target.price - slack : target.price + slack;
}
