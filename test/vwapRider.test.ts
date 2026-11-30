import { describe, expect, it } from 'vitest';

import { DEFAULT_STRATEGY, type StrategyParams } from '../src/strategy/params.js';
import {
  checkRiderExit,
  decideRiderEntry,
  nearestToTargetPremium,
  riderPremiumStop,
  type RiderReading,
} from '../src/strategy/vwapRider.js';
import { ist } from './marketFixtures.js';

const on: StrategyParams = {
  ...DEFAULT_STRATEGY,
  rider: { ...DEFAULT_STRATEGY.rider, enabled: true },
};
const DAY = '2026-10-21';

function reading(overrides: Partial<RiderReading> = {}): RiderReading {
  return { index: 'NIFTY', futuresPrice: 25_050, vwap: 25_000, coreDataOk: true, ...overrides };
}

function entryAt(hhmm: string, overrides: Partial<Parameters<typeof decideRiderEntry>[0]> = {}) {
  return decideRiderEntry(
    { now: ist(DAY, hhmm), readings: [reading()], flat: true, riderTradesToday: 0, ...overrides },
    on,
  );
}

describe('decideRiderEntry', () => {
  it('is off by default', () => {
    expect(
      decideRiderEntry(
        { now: ist(DAY, '10:00'), readings: [reading()], flat: true, riderTradesToday: 0 },
        DEFAULT_STRATEGY,
      ),
    ).toEqual({ action: 'SKIP', reason: 'rider-off' });
  });

  it('buys a call at 10:00 when the future is above VWAP', () => {
    expect(entryAt('10:00')).toMatchObject({ action: 'BUY', index: 'NIFTY', side: 'CE' });
  });

  it('buys a put when the future is below VWAP', () => {
    expect(entryAt('10:00', { readings: [reading({ futuresPrice: 24_950 })] })).toMatchObject({
      action: 'BUY',
      side: 'PE',
    });
  });

  it('still buys on a cycle that runs a few minutes late, but not after the 5-minute slot', () => {
    expect(entryAt('10:04').action).toBe('BUY');
    expect(entryAt('10:05')).toEqual({ action: 'SKIP', reason: 'not-check-time' });
    expect(entryAt('09:55')).toEqual({ action: 'SKIP', reason: 'not-check-time' });
  });

  it('waits while any trade is open and takes one rider trade a day', () => {
    expect(entryAt('10:00', { flat: false })).toEqual({ action: 'SKIP', reason: 'position-open' });
    expect(entryAt('10:00', { riderTradesToday: 1 })).toEqual({
      action: 'SKIP',
      reason: 'rider-trade-done',
    });
  });

  it('skips without futures or VWAP data, and when the future sits exactly on VWAP', () => {
    expect(entryAt('10:00', { readings: [reading({ vwap: null })] })).toEqual({
      action: 'SKIP',
      reason: 'data-missing',
    });
    expect(entryAt('10:00', { readings: [reading({ coreDataOk: false })] })).toEqual({
      action: 'SKIP',
      reason: 'data-missing',
    });
    expect(entryAt('10:00', { readings: [reading({ futuresPrice: 25_000 })] })).toEqual({
      action: 'SKIP',
      reason: 'at-vwap',
    });
  });
});

describe('checkRiderExit', () => {
  const call = { side: 'CE' as const, enteredAt: ist(DAY, '10:00') };
  const exitAt = (hhmm: string, read: RiderReading | null, position = call) =>
    checkRiderExit({ now: ist(DAY, hhmm), position, reading: read }, on);
  const below = reading({ futuresPrice: 24_990 });

  it('holds between half-hour marks even when the future dips under VWAP', () => {
    expect(exitAt('10:15', below)).toEqual({ action: 'HOLD' });
  });

  it('sells a call at a half-hour mark when the future closes under VWAP', () => {
    expect(exitAt('10:30', below)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
    expect(exitAt('11:00', below)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
  });

  it('holds a call at the mark while the future stays above VWAP', () => {
    expect(exitAt('10:30', reading())).toEqual({ action: 'HOLD' });
  });

  it('sells a put when the future closes above VWAP at a mark', () => {
    const put = { side: 'PE' as const, enteredAt: ist(DAY, '10:00') };
    expect(exitAt('12:00', reading(), put)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
    expect(exitAt('12:00', below, put)).toEqual({ action: 'HOLD' });
  });

  it('does not sell at the mark of its own buy', () => {
    expect(exitAt('10:00', below)).toEqual({ action: 'HOLD' });
  });

  it('squares off at 15:10 and sells a position left from an earlier day', () => {
    expect(exitAt('15:10', reading())).toEqual({ action: 'EXIT', reason: 'square-off' });
    expect(
      exitAt('09:30', reading(), { side: 'CE', enteredAt: ist('2026-10-20', '10:00') }),
    ).toEqual({ action: 'EXIT', reason: 'stale-position' });
  });

  it('holds when the reading is missing', () => {
    expect(exitAt('10:30', null)).toEqual({ action: 'HOLD' });
  });
});

describe('rider stop and contract', () => {
  it('sets a fixed stop 20% under the buy price, rounded down to a tick', () => {
    expect(riderPremiumStop(200, on)).toBe(160);
    expect(riderPremiumStop(201.55, on)).toBe(161.2);
  });

  it('picks the ask nearest ₹200, the cheaper one on a tie, and skips missing prices', () => {
    const pick = (asks: Array<number | null>) =>
      nearestToTargetPremium(
        asks.map((ask, i) => ({ symbol: `S${i}`, ask })),
        on,
      )?.symbol ?? null;
    expect(pick([150, 188, 230])).toBe('S1');
    expect(pick([190, 210])).toBe('S0');
    expect(pick([null, 0, 260])).toBe('S2');
    expect(pick([null])).toBeNull();
  });
});
