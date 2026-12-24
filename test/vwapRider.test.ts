import { describe, expect, it } from 'vitest';

import {
  checkStopOrder,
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
  inRiderMinHold,
  isRiderStrongDay,
  nearestToTargetPremium,
  riderLots,
  riderStrongDayReasons,
  riderEmergencyStop,
  riderPremiumStop,
  riderSwitch,
  riderWallNow,
  riderWallReached,
  riderWallTarget,
  type RiderReading,
} from '../src/strategy/vwapRider.js';
import { ist } from './marketFixtures.js';

const on: StrategyParams = {
  ...DEFAULT_STRATEGY,
  rider: { ...DEFAULT_STRATEGY.rider, enabled: true },
};
const DAY = '2026-10-21';

function reading(overrides: Partial<RiderReading> = {}): RiderReading {
  return {
    index: 'NIFTY',
    futuresPrice: 25_050,
    vwap: 25_000,
    coreDataOk: true,
    score: 2,
    ...overrides,
  };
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
    expect(
      entryAt('10:00', { readings: [reading({ futuresPrice: 24_950, score: -2 })] }),
    ).toMatchObject({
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

  it('picks the ask nearest ₹300, the cheaper one on a tie, and skips missing prices', () => {
    expect(on.rider.targetPremium).toBe(300);
    const pick = (asks: Array<number | null>) =>
      nearestToTargetPremium(
        asks.map((ask, i) => ({ symbol: `S${i}`, ask })),
        on,
      )?.symbol ?? null;
    // Under ₹300 when nothing dearer is near: ₹288 beats ₹330.
    expect(pick([200, 288, 330])).toBe('S1');
    expect(pick([290, 310])).toBe('S0');
    expect(pick([null, 0, 360])).toBe('S2');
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

describe('rider 15-minute trend filter (2026-12-24, off by default)', () => {
  const trend = (higherTrend: 'up' | 'down' | 'flat' | null) => ({ chart: { higherTrend } });
  const skipOn: StrategyParams = { ...on, rider: { ...on.rider, skipWhenTrendAgainst: true } };
  const entryAt = (hhmm: string, overrides: Partial<Parameters<typeof decideRiderEntry>[0]> = {}) =>
    decideRiderEntry(
      { now: ist(DAY, hhmm), readings: [reading()], flat: true, riderTradesToday: 0, ...overrides },
      skipOn,
    );

  it('is off by default', () => {
    expect(DEFAULT_STRATEGY.rider.skipWhenTrendAgainst).toBe(false);
  });

  it('skips a call against a falling 15-minute trend and a put against a rising one', () => {
    expect(entryAt('10:00', { readings: [reading(trend('down'))] })).toEqual({
      action: 'SKIP',
      reason: 'trend-against',
    });
    expect(
      entryAt('10:00', {
        readings: [reading({ futuresPrice: 24_950, score: -2, ...trend('up') })],
      }),
    ).toEqual({ action: 'SKIP', reason: 'trend-against' });
  });

  it('buys with the trend, on a flat trend, or with no chart reading', () => {
    expect(entryAt('10:00', { readings: [reading(trend('up'))] }).action).toBe('BUY');
    expect(entryAt('10:00', { readings: [reading(trend('flat'))] }).action).toBe('BUY');
    expect(entryAt('10:00', { readings: [reading(trend(null))] }).action).toBe('BUY');
    expect(entryAt('10:00', { readings: [reading({ chart: null })] }).action).toBe('BUY');
    expect(entryAt('10:00').action).toBe('BUY');
  });

  it('buys against the trend with skipWhenTrendAgainst off', () => {
    const off: StrategyParams = { ...on, rider: { ...on.rider, skipWhenTrendAgainst: false } };
    expect(
      decideRiderEntry(
        {
          now: ist(DAY, '10:00'),
          readings: [reading(trend('down'))],
          flat: true,
          riderTradesToday: 0,
        },
        off,
      ).action,
    ).toBe('BUY');
  });
});

describe('rider confidence tiers', () => {
  it('skips when the 8 market signals point against the side, unless switched off', () => {
    expect(entryAt('10:00', { readings: [reading({ score: -1 })] })).toEqual({
      action: 'SKIP',
      reason: 'signals-against',
    });
    // A put needs the signals not to point up.
    expect(entryAt('10:00', { readings: [reading({ futuresPrice: 24_950, score: 1 })] })).toEqual({
      action: 'SKIP',
      reason: 'signals-against',
    });
    // Signals level with the side are not against it.
    expect(entryAt('10:00', { readings: [reading({ score: 0 })] }).action).toBe('BUY');
    const noSkip: StrategyParams = { ...on, rider: { ...on.rider, skipWhenSignalsAgainst: false } };
    expect(
      decideRiderEntry(
        {
          now: ist(DAY, '10:00'),
          readings: [reading({ score: -1 })],
          flat: true,
          riderTradesToday: 0,
        },
        noSkip,
      ).action,
    ).toBe('BUY');
  });

  it('calls a strong day when VIX is up 2% or more and the signals are not against the side', () => {
    const strong = (vixPct: number | null, score: number, params = on) =>
      isRiderStrongDay({ vixPct, side: 'CE', score }, params);
    expect(strong(2, 0)).toBe(true);
    expect(strong(3.5, 4)).toBe(true);
    expect(strong(1.9, 4)).toBe(false);
    expect(strong(3, -1)).toBe(false);
    expect(strong(null, 4)).toBe(false);
    expect(isRiderStrongDay({ vixPct: 3, side: 'PE', score: -2 }, on)).toBe(true);
    const off: StrategyParams = { ...on, rider: { ...on.rider, strongDayVixRisePct: 0 } };
    expect(strong(5, 4, off)).toBe(false);
  });

  it('also calls a strong day on a 0.5% or bigger opening gap either way, never against the signals', () => {
    const reasons = (vixPct: number, gapPct: number | null, score = 2, params = on) =>
      riderStrongDayReasons({ vixPct, gapPct, side: 'CE', score }, params);
    expect(reasons(1, 0.6)).toEqual(['big-gap']);
    expect(reasons(1, -0.5)).toEqual(['big-gap']);
    expect(reasons(1, 0.4)).toEqual([]);
    expect(reasons(1, null)).toEqual([]);
    expect(reasons(2.5, 0.7)).toEqual(['vix-up', 'big-gap']);
    expect(reasons(3, 1, -1)).toEqual([]);
    const noGap: StrategyParams = { ...on, rider: { ...on.rider, strongDayGapPct: 0 } };
    expect(reasons(1, 1, 2, noGap)).toEqual([]);
  });

  it('keeps 1 lot on a strong day for now, and buys more only when strongDayLots is raised', () => {
    expect(riderLots(true, on)).toBe(1);
    expect(riderLots(false, on)).toBe(1);
    const twoLots: StrategyParams = { ...on, rider: { ...on.rider, strongDayLots: 2 } };
    expect(riderLots(true, twoLots)).toBe(2);
    expect(riderLots(false, twoLots)).toBe(1);
  });

  it('does not sell a strong-day trade on the VWAP check, but still squares it off', () => {
    const strongCall = { side: 'CE' as const, enteredAt: ist(DAY, '10:00'), riderStrongDay: true };
    const under = reading({ futuresPrice: 24_990 });
    const exit = (hhmm: string) =>
      checkRiderExit({ now: ist(DAY, hhmm), position: strongCall, reading: under }, on);
    expect(exit('10:30')).toEqual({ action: 'HOLD' });
    expect(exit('12:00')).toEqual({ action: 'HOLD' });
    expect(exit('15:10')).toEqual({ action: 'EXIT', reason: 'square-off' });
  });
});

describe('rider minimum hold (15 minutes, −45% emergency stop)', () => {
  const trade: OpenPosition = {
    symbol: 'NIFTY26OCT24900CE',
    index: 'NIFTY',
    side: 'CE',
    strike: 24_900,
    expiry: '2026-10-27',
    token: 1,
    entryPrice: 200,
    enteredAt: ist(DAY, '10:00'),
    peakPrice: 200,
    troughPrice: 200,
    lotSize: 65,
    entryDelta: 0.5,
    entrySpot: 25_000,
    stopSpot: null,
    premiumStop: 160,
    setup: 'vwap-rider',
  };
  const noHold: StrategyParams = { ...on, rider: { ...on.rider, minHoldMinutes: 0 } };
  const bar = (hhmm: string, low: number) => ({
    t: ist(DAY, hhmm).toISOString(),
    o: 200,
    h: 200,
    l: low,
    c: low,
    v: 1_000,
  });
  const stopAt = (hhmm: string, bars: ReturnType<typeof bar>[], lastPrice: number) =>
    checkStopOrder(
      { now: ist(DAY, hhmm), position: trade, bars, lastPrice, bid: lastPrice, reprice: false },
      on,
    );

  it('sets the emergency stop 45% under the buy price, rounded down to a tick', () => {
    expect(riderEmergencyStop(200, on)).toBe(110);
    expect(riderEmergencyStop(201.55, on)).toBe(110.85);
  });

  it('lasts 15 minutes from the buy, and not at all when switched off', () => {
    const lastSecond = new Date(ist(DAY, '10:15').getTime() - 1_000);
    expect(inRiderMinHold(trade, lastSecond, on)).toBe(true);
    expect(inRiderMinHold(trade, ist(DAY, '10:15'), on)).toBe(false);
    expect(inRiderMinHold(trade, ist(DAY, '10:05'), noHold)).toBe(false);
  });

  it('uses only the emergency stop during the hold, then the 20% stop', () => {
    expect(stopTriggerPrice(trade, on, ist(DAY, '10:05'))).toBe(110);
    expect(stopTriggerPrice(trade, on, ist(DAY, '10:15'))).toBe(160);
    expect(stopTriggerPrice(trade, noHold, ist(DAY, '10:05'))).toBe(160);
    // A bot trade has no hold.
    expect(stopTriggerPrice({ ...trade, setup: 'bot' }, on, ist(DAY, '10:05'))).toBe(160);
  });

  it('rides a dip past the 20% stop in the hold, but sells at the emergency stop', () => {
    expect(stopAt('10:05', [bar('10:04', 130)], 131)).toEqual({ action: 'HOLD' });
    expect(stopAt('10:05', [bar('10:04', 109)], 109).action).toBe('SOLD');
  });

  it('judges the trade from the end of the hold: a dip inside it does not sell it later', () => {
    // The 10:14 candle fell under the 20% stop during the hold; by 10:16 the option is back up.
    expect(stopAt('10:16', [bar('10:14', 130), bar('10:15', 170)], 172)).toEqual({
      action: 'HOLD',
    });
    // A candle after the hold that trades under the 20% stop sells it.
    expect(stopAt('10:16', [bar('10:14', 170), bar('10:15', 158)], 158).action).toBe('SOLD');
  });

  it('leaves out the minute the hold ends in, when it ends part-way through', () => {
    // Bought 20 seconds past 10:00, so the hold ends 20 seconds into the 10:15 candle.
    const enteredAt = new Date(ist(DAY, '10:00').getTime() + 20_000);
    const check = (hhmm: string, bars: ReturnType<typeof bar>[], lastPrice: number) =>
      checkStopOrder(
        {
          now: new Date(ist(DAY, hhmm).getTime() + 40_000),
          position: { ...trade, enteredAt },
          bars,
          lastPrice,
          bid: lastPrice,
          reprice: false,
        },
        on,
      );
    expect(check('10:15', [bar('10:15', 158)], 172)).toEqual({ action: 'HOLD' });
    expect(check('10:16', [bar('10:15', 158), bar('10:16', 170)], 172)).toEqual({ action: 'HOLD' });
    // Under the 20% stop now, or in a candle that began after the hold: sold.
    expect(check('10:15', [bar('10:15', 158)], 158).action).toBe('SOLD');
    expect(check('10:16', [bar('10:16', 158)], 172).action).toBe('SOLD');
  });

  it('waits for the hold to end before the VWAP check', () => {
    const late = { side: 'CE' as const, enteredAt: ist(DAY, '10:20') };
    const under = reading({ futuresPrice: 24_990 });
    const exit = (hhmm: string, params: StrategyParams) =>
      checkRiderExit({ now: ist(DAY, hhmm), position: late, reading: under }, params);
    expect(exit('10:30', on)).toEqual({ action: 'HOLD' });
    expect(exit('11:00', on)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
    expect(exit('10:30', noHold)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
  });
});

describe('rider sale at the option wall (2026-12-21)', () => {
  const walls = { callWall: 26_000, putWall: 25_800 };
  const off: StrategyParams = { ...on, rider: { ...on.rider, wallExit: null } };
  const follow: StrategyParams = {
    ...on,
    rider: { ...on.rider, wallExit: { nearPct: 0.15, follow: true } },
  };

  it('notes the call wall for a call and the put wall for a put', () => {
    expect(on.rider.wallExit).toEqual({ nearPct: 0.15, follow: false });
    expect(riderWallTarget({ side: 'CE', spot: 25_861, ...walls }, on)).toBe(26_000);
    expect(riderWallTarget({ side: 'PE', spot: 25_861, ...walls }, on)).toBe(25_800);
  });

  it('notes no wall when NIFTY is already at it or past it, or when it is not known', () => {
    // 0.15% of 25,800 is 38.7 points: 25,838 is at the put wall, 25,790 is past it.
    expect(riderWallTarget({ side: 'PE', spot: 25_838, ...walls }, on)).toBeNull();
    expect(riderWallTarget({ side: 'PE', spot: 25_790, ...walls }, on)).toBeNull();
    expect(riderWallTarget({ side: 'CE', spot: 25_962, ...walls }, on)).toBeNull();
    expect(riderWallTarget({ side: 'CE', spot: 26_010, ...walls }, on)).toBeNull();
    expect(
      riderWallTarget({ side: 'CE', spot: 25_861, callWall: null, putWall: 25_800 }, on),
    ).toBeNull();
    expect(riderWallTarget({ side: 'CE', spot: null, ...walls }, on)).toBeNull();
  });

  it('keeps the wall noted at the buy when follow is false (the default)', () => {
    const chain = [
      { side: 'CE' as const, oi: 900_000 },
      { side: 'PE' as const, oi: 700_000 },
    ];
    const put = { side: 'PE' as const, entrySpot: 25_861, wallTarget: 25_800 };
    const seen = (putWall: number | null) => ({ callWall: 26_000, putWall, chain });
    expect(riderWallNow(put, seen(25_700), on)).toBe(25_800);
    expect(riderWallNow(put, seen(25_850), on)).toBe(25_800);
    expect(
      riderWallNow({ side: 'PE', entrySpot: 25_861, wallTarget: null }, seen(25_700), on),
    ).toBeNull();
  });

  it('reads the wall again at a review and follows it when it moves', () => {
    const on = follow;
    const chain = [
      { side: 'CE' as const, oi: 900_000 },
      { side: 'PE' as const, oi: 700_000 },
      { side: 'PE' as const, oi: 400_000 },
    ];
    const put = { side: 'PE' as const, entrySpot: 25_861, wallTarget: 25_800 };
    const seen = (putWall: number | null) => ({ callWall: 26_000, putWall, chain });
    expect(riderWallNow(put, seen(25_700), on)).toBe(25_700);
    expect(riderWallNow(put, seen(25_800), on)).toBe(25_800);
    // A wall NIFTY had already reached at the buy is no wall ahead.
    expect(riderWallNow(put, seen(25_850), on)).toBeNull();
    // It cannot be read: the last wall stays.
    expect(riderWallNow(put, seen(null), on)).toBe(25_800);
    expect(riderWallNow(put, { ...seen(25_700), chain: [] }, on)).toBe(25_800);
    const missing = [...chain, { side: 'PE' as const, oi: 0 }];
    expect(riderWallNow(put, { ...seen(25_700), chain: missing }, on)).toBe(25_800);
    expect(riderWallNow({ side: 'PE', entrySpot: 25_861 }, seen(null), on)).toBeNull();
    // Only the trade's own side counts.
    const callMissing = [...chain, { side: 'CE' as const, oi: 0 }];
    expect(riderWallNow(put, { ...seen(25_700), chain: callMissing }, on)).toBe(25_700);
  });

  it('counts the wall as reached within 0.15% of it, and not before', () => {
    const put = { side: 'PE' as const, wallTarget: 25_800 };
    expect(riderWallReached(put, 25_839, on)).toBe(false);
    expect(riderWallReached(put, 25_838, on)).toBe(true);
    expect(riderWallReached(put, 25_700, on)).toBe(true);
    const call = { side: 'CE' as const, wallTarget: 26_000 };
    expect(riderWallReached(call, 25_960, on)).toBe(false);
    expect(riderWallReached(call, 25_961, on)).toBe(true);
  });

  it('never sells a trade without a wall, or without an index price', () => {
    expect(riderWallReached({ side: 'CE' }, 26_500, on)).toBe(false);
    expect(riderWallReached({ side: 'CE', wallTarget: null }, 26_500, on)).toBe(false);
    expect(riderWallReached({ side: 'CE', wallTarget: 26_000 }, null, on)).toBe(false);
  });

  it('is off with wallExit null', () => {
    expect(riderWallTarget({ side: 'CE', spot: 25_861, ...walls }, off)).toBeNull();
    expect(riderWallReached({ side: 'CE', wallTarget: 26_000 }, 26_100, off)).toBe(false);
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
