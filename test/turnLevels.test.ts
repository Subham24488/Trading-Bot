import { describe, expect, it } from 'vitest';

import { DEFAULT_STRATEGY } from '../src/strategy/params.js';
import {
  findTurnLevels,
  reversalDue,
  turnAgainst,
  type TurnLevel,
} from '../src/strategy/turnLevels.js';
import type { IntradayBar } from '../src/universe/types.js';
import { turningDay } from './marketFixtures.js';

const rule = DEFAULT_STRATEGY.turnLevels;

describe('findTurnLevels: where NIFTY turned this month', () => {
  const levels = (today: string, ...days: IntradayBar[][]) =>
    findTurnLevels(days.flat(), today, rule);
  const highs = (today: string, ...days: IntradayBar[][]) =>
    levels(today, ...days)
      .filter((level) => level.kind === 'high')
      .map((level) => level.price);

  it('finds the highs it fell from and the lows it rose from', () => {
    expect(
      levels(
        '2026-12-03',
        turningDay('2026-12-01', 25_850, 26_000, 25_850),
        turningDay('2026-12-02', 25_850, 26_010, 25_850),
      ),
    ).toEqual([
      { kind: 'high', price: 26_000 },
      { kind: 'high', price: 26_010 },
      // Between the two days. The last low does not count: NIFTY has not risen from it yet.
      { kind: 'low', price: 25_850 },
    ]);
  });

  it('needs a rise of 0.25% to a high: 65 points at 26,000, not 64', () => {
    const riseOf = (points: number) =>
      highs('2026-12-02', turningDay('2026-12-01', 26_000 - points, 26_000, 25_850));
    expect(riseOf(64)).toEqual([]);
    expect(riseOf(65)).toEqual([26_000]);
  });

  it('needs a fall of 0.5% before the high is passed: 130 points at 26,000, not 129', () => {
    const fallOf = (points: number) =>
      highs(
        '2026-12-03',
        turningDay('2026-12-01', 25_850, 26_000, 26_000 - points),
        turningDay('2026-12-02', 26_000 - points, 26_100, 25_900),
      );
    expect(fallOf(129)).toEqual([26_100]);
    expect(fallOf(130)).toEqual([26_000, 26_100]);
  });

  it('counts only days of this month before today', () => {
    expect(
      highs(
        '2026-12-02',
        turningDay('2026-11-30', 25_850, 26_000, 25_850),
        turningDay('2026-12-01', 25_850, 26_010, 25_850),
        turningDay('2026-12-02', 25_850, 26_020, 25_850),
      ),
    ).toEqual([26_010]);
    // On the first trading day of a month there are none yet.
    expect(
      levels(
        '2026-12-01',
        turningDay('2026-11-27', 25_850, 26_000, 25_850),
        turningDay('2026-11-30', 25_850, 26_000, 25_850),
      ),
    ).toEqual([]);
  });

  it('reads the moves to and from a level across days, also from last month and up to now', () => {
    // It opened at its high on the 1st, 160 points over the close of November, and had fallen only
    // 80 points by that evening; the rest came today.
    const lastMonth = turningDay('2026-11-30', 25_900, 25_870, 25_850);
    const first = turningDay('2026-12-01', 26_010, 25_950, 25_930);
    expect(highs('2026-12-02', lastMonth, first)).toEqual([]);
    expect(
      highs('2026-12-02', lastMonth, first, turningDay('2026-12-02', 25_930, 25_860, 25_900)),
    ).toEqual([26_010]);
  });

  it('leaves out a short special session, such as Diwali evening', () => {
    const before = turningDay('2026-11-06', 25_850, 26_000, 25_900);
    const diwali = turningDay('2026-11-08', 25_900, 26_050, 25_850, 60);
    const later = turningDay('2026-11-09', 25_900, 25_850, 25_900);
    // Its 26,050 is no level, and does not count as passing the 26,000 of the day before.
    expect(highs('2026-11-10', before, diwali, later)).toEqual([26_000]);
  });

  it('finds nothing without candles', () => {
    expect(levels('2026-12-02')).toEqual([]);
  });
});

// The highs near 25,452, where the rider bought its call on 2026-12-30.
const december: TurnLevel[] = [
  { kind: 'high', price: 25_429 },
  { kind: 'high', price: 25_471 },
  { kind: 'high', price: 25_472 },
  { kind: 'low', price: 25_440 },
];

describe('turnAgainst: whether NIFTY stands where it turned before', () => {
  const at = (side: 'CE' | 'PE', spot: number, levels = december) =>
    turnAgainst(levels, side, spot, 600, rule);

  it('waits for a put instead of a call near two or more highs', () => {
    expect(at('CE', 25_452.15)).toEqual({
      side: 'PE',
      from: 25_452.15,
      minute: 600,
      turns: [25_429, 25_471, 25_472],
    });
    // One low nearby is not enough to hold back a put, and the highs do not count for it.
    expect(at('PE', 25_452.15)).toBeNull();
  });

  it('waits for a call instead of a put near two or more lows', () => {
    const lows: TurnLevel[] = [
      { kind: 'low', price: 25_440 },
      { kind: 'low', price: 25_460 },
    ];
    expect(at('PE', 25_452.15, lows)).toMatchObject({ side: 'CE', turns: [25_440, 25_460] });
    expect(at('CE', 25_452.15, lows)).toBeNull();
  });

  it('counts levels up to 25 points away, and needs two', () => {
    expect(at('CE', 25_454)?.turns).toEqual([25_429, 25_471, 25_472]);
    expect(at('CE', 25_454.05)?.turns).toEqual([25_471, 25_472]);
    expect(at('CE', 25_446)?.turns).toEqual([25_429, 25_471]);
    expect(at('CE', 25_445.95)).toBeNull();
  });
});

describe('reversalDue: whether NIFTY has turned there again', () => {
  const put = { side: 'PE', from: 25_452.15, minute: 600, turns: [25_429, 25_471] } as const;
  const call = { ...put, side: 'CE' } as const;
  const due = (waiting: typeof put | typeof call, spot: number, minute = 640) =>
    reversalDue({ ...waiting, turns: [...waiting.turns] }, spot, minute, rule);

  it('needs 50 points the right way: down for a put, up for a call', () => {
    expect(due(put, 25_402.2)).toBe(false);
    expect(due(put, 25_402.15)).toBe(true);
    expect(due(put, 25_502.15)).toBe(false);
    expect(due(call, 25_502.1)).toBe(false);
    expect(due(call, 25_502.15)).toBe(true);
    expect(due(call, 25_402.15)).toBe(false);
  });

  it('counts for 2 hours, from the next check on', () => {
    expect(due(put, 25_300, 600)).toBe(false);
    expect(due(put, 25_300, 605)).toBe(true);
    expect(due(put, 25_300, 720)).toBe(true);
    expect(due(put, 25_300, 721)).toBe(false);
  });
});
