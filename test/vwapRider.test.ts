import { describe, expect, it } from 'vitest';

import {
  riderLockPrice,
  riderTradesToday,
  stopTriggerPrice,
  summarizeDay,
  type DayRow,
  type OpenPosition,
} from '../src/strategy/decisionEngine.js';
import { DEFAULT_STRATEGY, type StrategyParams } from '../src/strategy/params.js';
import {
  checkRiderExit,
  decideRiderEntry,
  nearestToTargetPremium,
  riderPremiumStop,
  riderSwitch,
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

describe('rider trades beside the bot', () => {
  const row = (
    action: 'BUY' | 'EXIT',
    hhmm: string,
    setup: DayRow['setup'],
    netPnlInr: number | null = null,
  ): DayRow => ({
    action,
    decidedAt: ist(DAY, hhmm),
    buyPrice: 200,
    sellPrice: action === 'EXIT' ? 180 : null,
    trigger: 'cycle',
    netPnlInr,
    setup,
  });
  const rows = [
    row('BUY', '10:00', 'vwap-rider'),
    row('EXIT', '11:00', 'vwap-rider', -1_500),
    row('BUY', '11:20', 'bot'),
    row('EXIT', '11:40', undefined, -700),
  ];

  it('leaves rider trades out of the bot’s trade and loss limits, but not its cooldown', () => {
    expect(summarizeDay(rows, ist(DAY, '12:00'))).toEqual({
      trades: 1,
      losingTrades: 1,
      lastExitAt: ist(DAY, '11:40'),
      netPnlInr: -700,
    });
    expect(summarizeDay(rows.slice(0, 2), ist(DAY, '11:05')).lastExitAt).toEqual(ist(DAY, '11:00'));
    expect(riderTradesToday(rows, ist(DAY, '12:00'))).toBe(1);
    expect(riderTradesToday(rows, ist('2026-10-22', '10:00'))).toBe(0);
  });

  it('keeps a rider trade’s stop fixed until it is ₹50 up, then keeps 60% of its best gain', () => {
    const position: OpenPosition = {
      symbol: 'NIFTY26OCT24900CE',
      index: 'NIFTY',
      side: 'CE',
      strike: 24_900,
      expiry: '2026-10-27',
      token: 1,
      entryPrice: 200,
      enteredAt: ist(DAY, '10:00'),
      peakPrice: 260,
      troughPrice: 200,
      lotSize: 65,
      entryDelta: 0.6,
      entrySpot: 25_000,
      stopSpot: null,
      premiumStop: 160,
      setup: 'vwap-rider',
    };
    // ₹45 up: under the ₹50 start, so the 20% stop stays while the bot's lock has risen.
    expect(stopTriggerPrice({ ...position, peakPrice: 245 }, on)).toBe(160);
    expect(stopTriggerPrice({ ...position, peakPrice: 245, setup: 'bot' }, on)).toBeGreaterThan(
      200,
    );
    // ₹60 up: keeps 60% of the ₹60 gain, below the bot's ₹5 steps (buy + ₹50).
    expect(stopTriggerPrice(position, on)).toBeCloseTo(236, 6);
    expect(stopTriggerPrice({ ...position, setup: 'bot' }, on)).toBe(250);
  });

  it('starts the rider’s profit lock at ₹50 up, and not at all when switched off', () => {
    const trade = { entryPrice: 200, peakPrice: 200 };
    expect(riderLockPrice({ ...trade, peakPrice: 249.95 }, on)).toBeNull();
    expect(riderLockPrice({ ...trade, peakPrice: 250 }, on)).toBeCloseTo(230, 6);
    expect(riderLockPrice({ ...trade, peakPrice: 300 }, on)).toBeCloseTo(260, 6);
    const noLock: StrategyParams = { ...on, rider: { ...on.rider, lockFromInr: 0 } };
    expect(riderLockPrice({ ...trade, peakPrice: 300 }, noLock)).toBeNull();
  });
});

describe('riderSwitch (RIDER_ENABLED / RIDER_LIVE)', () => {
  it('is off unless asked for, and missing settings count as off', () => {
    expect(riderSwitch({ enabled: false, live: false }, 'paper')).toEqual({
      enabled: false,
      blocked: false,
    });
    expect(riderSwitch(undefined, undefined)).toEqual({ enabled: false, blocked: false });
  });

  it('runs in paper trading when asked for', () => {
    expect(riderSwitch({ enabled: true, live: false }, 'paper')).toEqual({
      enabled: true,
      blocked: false,
    });
  });

  it('stays off in live trading without RIDER_LIVE, and runs with it', () => {
    expect(riderSwitch({ enabled: true, live: false }, 'live')).toEqual({
      enabled: false,
      blocked: true,
    });
    expect(riderSwitch({ enabled: true, live: true }, 'live')).toEqual({
      enabled: true,
      blocked: false,
    });
    expect(riderSwitch({ enabled: false, live: true }, 'live')).toEqual({
      enabled: false,
      blocked: false,
    });
  });
});
