import { describe, expect, it } from 'vitest';

import { findKiteInstrument } from '../src/instruments/kiteInstruments.js';
import {
  checkStopOrder,
  riderLockPrice,
  riderTradesToday,
  stopReason,
  stopTriggerPrice,
  summarizeDay,
  type DayRow,
  type OpenPosition,
} from '../src/strategy/decisionEngine.js';
import { DEFAULT_STRATEGY, type StrategyParams } from '../src/strategy/params.js';
import {
  bigStocksAgainst,
  bigStocksShare,
  checkRiderExit,
  decideRiderEntry,
  decideSecondRiderEntry,
  inRiderMinHold,
  isRiderStrongDay,
  nearestToTargetPremium,
  riderExtraChecks,
  riderLots,
  riderStrongDayReasons,
  riderPremiumStop,
  riderSwitch,
  riderWallNow,
  riderWallReached,
  riderWallTarget,
  secondTradeParams,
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
    {
      now: ist(DAY, hhmm),
      readings: [reading()],
      riderTradeOpen: false,
      riderTradesToday: 0,
      ...overrides,
    },
    on,
  );
}

describe('decideRiderEntry', () => {
  it('is off by default', () => {
    expect(
      decideRiderEntry(
        {
          now: ist(DAY, '10:00'),
          readings: [reading()],
          riderTradeOpen: false,
          riderTradesToday: 0,
        },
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

  it('waits while a trade of its own is open and takes one rider trade a day', () => {
    expect(entryAt('10:00', { riderTradeOpen: true })).toEqual({
      action: 'SKIP',
      reason: 'position-open',
    });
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

describe('decideSecondRiderEntry', () => {
  const firstCall = { setup: 'vwap-rider', index: 'NIFTY', side: 'CE' } as const;
  function secondAt(
    hhmm: string,
    overrides: Partial<Parameters<typeof decideSecondRiderEntry>[0]> = {},
    params = on,
  ) {
    return decideSecondRiderEntry(
      {
        now: ist(DAY, hhmm),
        readings: [reading()],
        openTrades: [firstCall],
        riderTradesToday: 1,
        ...overrides,
      },
      params,
    );
  }

  it('buys at 12:00 on the side of the first trade while that is open', () => {
    expect(secondAt('12:00')).toMatchObject({ action: 'BUY', index: 'NIFTY', side: 'CE' });
    expect(secondAt('12:04').action).toBe('BUY');
    for (const time of ['10:00', '11:55', '12:05', '13:00']) {
      expect(secondAt(time)).toEqual({ action: 'SKIP', reason: 'not-check-time' });
    }
  });

  it('needs the rider’s first trade to be open, and only that one of its trades', () => {
    const botPut = { setup: 'bot', index: 'BANKNIFTY', side: 'PE' } as const;
    for (const openTrades of [[], [botPut], [firstCall, firstCall]]) {
      expect(secondAt('12:00', { openTrades })).toEqual({
        action: 'SKIP',
        reason: 'first-trade-not-open',
      });
    }
    // An open bot trade makes no difference, whatever its index and side.
    const openTrades = [botPut, firstCall];
    const bankNifty = reading({ index: 'BANKNIFTY' });
    expect(secondAt('12:00', { openTrades, readings: [bankNifty, reading()] })).toMatchObject({
      action: 'BUY',
      index: 'NIFTY',
      side: 'CE',
    });
    const atVwap = reading({ futuresPrice: 25_000 });
    expect(secondAt('12:00', { openTrades, readings: [bankNifty, atVwap] })).toEqual({
      action: 'SKIP',
      reason: 'at-vwap',
    });
  });

  it('buys one second trade a day', () => {
    expect(secondAt('12:00', { riderTradesToday: 2 })).toEqual({
      action: 'SKIP',
      reason: 'rider-trade-done',
    });
  });

  it('never buys a put beside a call, and follows the same signal rule as the first', () => {
    const put = { openTrades: [{ ...firstCall, side: 'PE' as const }] };
    expect(secondAt('12:00', put)).toEqual({ action: 'SKIP', reason: 'other-side' });
    expect(secondAt('12:00', { readings: [reading({ score: -1 })] })).toEqual({
      action: 'SKIP',
      reason: 'signals-against',
    });
  });

  it('is off with secondTrade null, and when the rider is off', () => {
    const noSecond = { ...on, rider: { ...on.rider, secondTrade: null } };
    expect(secondAt('12:00', {}, noSecond)).toEqual({ action: 'SKIP', reason: 'rider-off' });
    expect(secondAt('12:00', {}, DEFAULT_STRATEGY)).toEqual({
      action: 'SKIP',
      reason: 'rider-off',
    });
  });

  it('looks for its own option price and check time, and leaves the first trade’s settings alone', () => {
    const { rider } = secondTradeParams(on);
    expect([rider.checkMinute, rider.targetPremium]).toEqual([12 * 60, 200]);
    expect([on.rider.checkMinute, on.rider.targetPremium]).toEqual([10 * 60, 300]);
    expect(rider.stopLossPct).toBe(on.rider.stopLossPct);
  });

  it('counts the extra average-price checks from the buy', () => {
    expect(riderExtraChecks(ist(DAY, '10:00'), on)).toEqual([615, 620, 625]);
    expect(riderExtraChecks(ist(DAY, '12:00'), on)).toEqual([735, 740, 745]);
    // A cycle that ran late still counts from its 5-minute slot.
    expect(riderExtraChecks(ist(DAY, '12:03'), on)).toEqual([735, 740, 745]);
  });
});

describe('checkRiderExit', () => {
  const call = { side: 'CE' as const, enteredAt: ist(DAY, '10:00') };
  const exitAt = (hhmm: string, read: RiderReading | null, position = call) =>
    checkRiderExit({ now: ist(DAY, hhmm), position, reading: read }, on);
  const below = reading({ futuresPrice: 24_990 });

  it('holds between checks even when the future dips under VWAP', () => {
    for (const time of ['10:05', '10:10', '10:35', '10:45', '11:15']) {
      expect(exitAt(time, below)).toEqual({ action: 'HOLD' });
    }
  });

  it('also sells at 10:15, 10:20 and 10:25 when the future is under VWAP', () => {
    for (const time of ['10:15', '10:20', '10:25']) {
      expect(exitAt(time, below)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
      expect(exitAt(time, reading())).toEqual({ action: 'HOLD' });
    }
  });

  it('sells a put at the extra checks when the future is above VWAP', () => {
    const put = { side: 'PE' as const, enteredAt: ist(DAY, '10:00') };
    expect(exitAt('10:15', reading(), put)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
    expect(exitAt('10:15', below, put)).toEqual({ action: 'HOLD' });
  });

  it('does not miss the 10:15 check when that review starts a few milliseconds early', () => {
    const boughtAt = new Date(ist(DAY, '10:00').getTime() + 20_003);
    const reviewAt = new Date(ist(DAY, '10:15').getTime() + 20_001);
    expect(
      checkRiderExit(
        { now: reviewAt, position: { side: 'CE', enteredAt: boughtAt }, reading: below },
        on,
      ),
    ).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
  });

  it('skips the extra checks a late buy has not held long enough for', () => {
    const late = { side: 'CE' as const, enteredAt: ist(DAY, '10:04') };
    expect(exitAt('10:15', below, late)).toEqual({ action: 'HOLD' });
    expect(exitAt('10:20', below, late)).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
  });

  it('checks only on the hour and half-hour when the extra checks are off', () => {
    const off: StrategyParams = { ...on, rider: { ...on.rider, extraExitChecks: [] } };
    const exit = (hhmm: string) =>
      checkRiderExit({ now: ist(DAY, hhmm), position: call, reading: below }, off);
    expect(exit('10:15')).toEqual({ action: 'HOLD' });
    expect(exit('10:25')).toEqual({ action: 'HOLD' });
    expect(exit('10:30')).toEqual({ action: 'EXIT', reason: 'vwap-cross' });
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
  it('sets a fixed stop 18% under the buy price, rounded down to a tick', () => {
    expect(on.rider.stopLossPct).toBe(18);
    expect(riderPremiumStop(200, on)).toBe(164);
    expect(riderPremiumStop(201.55, on)).toBe(165.25);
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
      premiumStop: 164,
      setup: 'vwap-rider',
    };
    // ₹45 up: under the ₹50 start, so the 18% stop stays while the bot's lock has risen.
    expect(stopTriggerPrice({ ...position, peakPrice: 245 }, on)).toBe(164);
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
          riderTradeOpen: false,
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
    expect(exit('10:15')).toEqual({ action: 'HOLD' });
    expect(exit('10:30')).toEqual({ action: 'HOLD' });
    expect(exit('12:00')).toEqual({ action: 'HOLD' });
    expect(exit('15:10')).toEqual({ action: 'EXIT', reason: 'square-off' });
  });
});

describe('rider minimum hold (first 15 minutes)', () => {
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
    premiumStop: 164,
    setup: 'vwap-rider',
  };
  const noHold: StrategyParams = { ...on, rider: { ...on.rider, minHoldMinutes: 0 } };
  const bar = (hhmm: string, low: number, open = 200) => ({
    t: ist(DAY, hhmm).toISOString(),
    o: open,
    h: open,
    l: low,
    c: low,
    v: 1_000,
  });
  const stopAt = (hhmm: string, bars: ReturnType<typeof bar>[], lastPrice: number) =>
    checkStopOrder(
      { now: ist(DAY, hhmm), position: trade, bars, lastPrice, bid: lastPrice, reprice: false },
      on,
    );

  it('lasts 15 minutes from the buy, and not at all when switched off', () => {
    const lastSecond = new Date(ist(DAY, '10:15').getTime() - 1_000);
    expect(inRiderMinHold(trade, lastSecond, on)).toBe(true);
    expect(inRiderMinHold(trade, ist(DAY, '10:15'), on)).toBe(false);
    expect(inRiderMinHold(trade, ist(DAY, '10:05'), noHold)).toBe(false);
  });

  it('has the same 18% stop from the buy on, during the hold and after it', () => {
    expect(stopTriggerPrice(trade, on, ist(DAY, '10:00'))).toBe(164);
    expect(stopTriggerPrice(trade, on, ist(DAY, '10:05'))).toBe(164);
    expect(stopTriggerPrice(trade, on, ist(DAY, '10:15'))).toBe(164);
    expect(stopTriggerPrice(trade, noHold, ist(DAY, '10:05'))).toBe(164);
  });

  it('starts the profit lock only when the hold has ended', () => {
    const up = { ...trade, peakPrice: 260 };
    expect(stopTriggerPrice(up, on, ist(DAY, '10:10'))).toBe(164);
    // ₹60 up: keeps 60% of the gain.
    expect(stopTriggerPrice(up, on, ist(DAY, '10:15'))).toBeCloseTo(236, 6);
  });

  it('keeps a trade 15% down in the first 15 minutes, and sells it 18% down', () => {
    expect(stopAt('10:05', [bar('10:04', 170)], 171)).toEqual({ action: 'HOLD' });
    expect(stopAt('10:05', [bar('10:04', 163)], 163)).toEqual({ action: 'SOLD', price: 163.95 });
  });

  it('does not miss a fall to the stop in the last minute of the hold', () => {
    expect(stopAt('10:16', [bar('10:14', 163), bar('10:15', 170)], 172).action).toBe('SOLD');
    expect(stopAt('10:16', [bar('10:14', 170), bar('10:15', 163)], 163).action).toBe('SOLD');
  });

  it('does not sell at the profit lock on a price from inside the hold', () => {
    const up = { ...trade, peakPrice: 260 };
    const check = (bars: ReturnType<typeof bar>[]) =>
      checkStopOrder(
        { now: ist(DAY, '10:16'), position: up, bars, lastPrice: 255, bid: 255, reprice: false },
        on,
      );
    // 230 is under the lock (236): fine at 10:14, a sale at 10:15.
    expect(check([bar('10:14', 230, 250), bar('10:15', 250, 250)])).toEqual({ action: 'HOLD' });
    expect(check([bar('10:14', 250, 250), bar('10:15', 230, 250)]).action).toBe('SOLD');
  });

  it('holds the minute the hold ends in to the 18% stop, not the profit lock', () => {
    // Bought 20 seconds past 10:00, so the hold ends 20 seconds into the 10:15 candle.
    const enteredAt = new Date(ist(DAY, '10:00').getTime() + 20_000);
    const check = (hhmm: string, bars: ReturnType<typeof bar>[], lastPrice: number) =>
      checkStopOrder(
        {
          now: new Date(ist(DAY, hhmm).getTime() + 40_000),
          position: { ...trade, enteredAt, peakPrice: 260 },
          bars,
          lastPrice,
          bid: lastPrice,
          reprice: false,
        },
        on,
      );
    expect(check('10:15', [bar('10:15', 230, 250)], 250)).toEqual({ action: 'HOLD' });
    expect(check('10:16', [bar('10:15', 230, 250), bar('10:16', 245, 250)], 250)).toEqual({
      action: 'HOLD',
    });
    // Under the 18% stop in that minute, or under the lock in a later one: sold.
    expect(check('10:15', [bar('10:15', 163)], 250).action).toBe('SOLD');
    expect(check('10:16', [bar('10:15', 245, 250), bar('10:16', 230, 250)], 250).action).toBe(
      'SOLD',
    );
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

describe('rider option wall', () => {
  const walls = { callWall: 26_000, putWall: 25_800 };
  const off: StrategyParams = { ...on, rider: { ...on.rider, wallExit: null } };

  it('notes the call wall for a call and the put wall for a put', () => {
    expect(on.rider.wallExit).toEqual({ nearPct: 0.15, stopGapInr: 20 });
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

  it('reads the wall again at a review and follows it when it moves', () => {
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

  it('is never reached without a wall, or without an index price', () => {
    expect(riderWallReached({ side: 'CE' }, 26_500, on)).toBe(false);
    expect(riderWallReached({ side: 'CE', wallTarget: null }, 26_500, on)).toBe(false);
    expect(riderWallReached({ side: 'CE', wallTarget: 26_000 }, null, on)).toBe(false);
  });

  it('is off with wallExit null', () => {
    expect(riderWallTarget({ side: 'CE', spot: 25_861, ...walls }, off)).toBeNull();
    expect(riderWallReached({ side: 'CE', wallTarget: 26_000 }, 26_100, off)).toBe(false);
  });
});

describe('rider stop-loss at the option wall', () => {
  // Bought at ₹300 at 10:00: the planned stop is ₹246 (18% under).
  const trade: OpenPosition = {
    symbol: 'NIFTY26OCT24900CE',
    index: 'NIFTY',
    side: 'CE',
    strike: 24_900,
    expiry: '2026-10-27',
    token: 1,
    entryPrice: 300,
    enteredAt: ist(DAY, '10:00'),
    peakPrice: 330,
    troughPrice: 300,
    lotSize: 65,
    entryDelta: 0.5,
    entrySpot: 25_000,
    stopSpot: null,
    premiumStop: 246,
    setup: 'vwap-rider',
  };
  const at1100 = ist(DAY, '11:00');
  const stopOf = (changes: Partial<OpenPosition>, now = at1100) => {
    const position = { ...trade, ...changes };
    return [stopTriggerPrice(position, on, now), stopReason(position, on, now)];
  };

  it('uses the highest stop, and names the sale after it', () => {
    expect(stopOf({})).toEqual([246, 'stop-loss']);
    expect(stopOf({ wallStop: 310 })).toEqual([310, 'option-wall']);
    // A wall stop under the planned stop changes nothing.
    expect(stopOf({ wallStop: 240 })).toEqual([246, 'stop-loss']);
    // ₹60 up, the profit lock is at ₹336.
    expect(stopOf({ peakPrice: 360 })).toEqual([336, 'profit-lock']);
    expect(stopOf({ peakPrice: 360, wallStop: 330 })).toEqual([336, 'profit-lock']);
    expect(stopOf({ peakPrice: 360, wallStop: 340 })).toEqual([340, 'option-wall']);
  });

  it('works in the first 15 minutes too, when the profit lock still waits', () => {
    const at1010 = ist(DAY, '10:10');
    expect(stopOf({ peakPrice: 360 }, at1010)).toEqual([246, 'stop-loss']);
    expect(stopOf({ peakPrice: 360, wallStop: 330 }, at1010)).toEqual([330, 'option-wall']);
  });

  it('sells when the option falls to it, and holds above it', () => {
    const check = (low: number) =>
      checkStopOrder(
        {
          now: at1100,
          position: { ...trade, wallStop: 310 },
          bars: [{ t: ist(DAY, '10:59').toISOString(), o: 325, h: 325, l: low, c: low, v: 1_000 }],
          lastPrice: low,
          bid: low,
          reprice: false,
        },
        on,
      );
    expect(check(311)).toEqual({ action: 'HOLD' });
    expect(check(309)).toEqual({ action: 'SOLD', price: 309.95 });
  });

  it('names a bot sale after its profit lock or its stop, as before', () => {
    const bot = { ...trade, setup: 'bot' as const, peakPrice: 305, premiumStop: 290 };
    expect(stopReason(bot, on, at1100)).toBe('stop-loss');
    expect(stopReason({ ...bot, peakPrice: 312 }, on, at1100)).toBe('profit-lock');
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

describe('big stocks rule', () => {
  const rule = DEFAULT_STRATEGY.rider.bigStocks!;
  const symbols = Object.keys(rule.weights);
  const off: StrategyParams = { ...on, rider: { ...on.rider, bigStocks: null } };
  /** Every big stock moved `move` %. */
  const all = (move: number) => Object.fromEntries(symbols.map((symbol) => [symbol, move]));

  it('counts how much of the biggest stocks moved the way of the trade, by index weight', () => {
    // HDFC Bank rose and the other nine fell: it is 11.09 of the ten's 54.66, so 20.3%.
    const moves = { ...all(-0.2), HDFCBANK: 0.1 };
    expect(bigStocksShare('CE', moves, on)).toBe(20.3);
    expect(bigStocksShare('PE', moves, on)).toBe(79.7);
    expect(bigStocksShare('CE', all(0.3), on)).toBe(100);
    // A price that did not change is on neither side.
    expect(bigStocksShare('CE', all(0), on)).toBe(0);
    expect(bigStocksShare('PE', all(0), on)).toBe(0);
  });

  it('stops the trade under 20%, not at 20%', () => {
    expect(rule.minSharePct).toBe(20);
    expect(bigStocksAgainst(19.9, on)).toBe(true);
    expect(bigStocksAgainst(20, on)).toBe(false);
    // ICICI Bank alone (18.3%) is too little; HDFC Bank alone (20.3%) is just enough.
    const alone = (symbol: string) => bigStocksShare('CE', { ...all(-1), [symbol]: 1 }, on)!;
    expect(bigStocksAgainst(alone('ICICIBANK'), on)).toBe(true);
    expect(bigStocksAgainst(alone('HDFCBANK'), on)).toBe(false);
  });

  it('counts only the stocks it could read, and says nothing with fewer than 8', () => {
    const { HDFCBANK, ICICIBANK, ...eight } = all(-1);
    expect([HDFCBANK, ICICIBANK]).toEqual([-1, -1]);
    // Reliance rose: 7.65 of the eight stocks' 33.58.
    expect(bigStocksShare('CE', { ...eight, RELIANCE: 1 }, on)).toBe(22.8);
    const { RELIANCE, ...seven } = eight;
    expect(RELIANCE).toBe(-1);
    expect(bigStocksShare('CE', seven, on)).toBeNull();
    expect(bigStocksShare('CE', {}, on)).toBeNull();
  });

  it('is off with bigStocks: null', () => {
    expect(bigStocksShare('CE', all(-1), off)).toBeNull();
    expect(bigStocksAgainst(0, off)).toBe(false);
  });

  it('finds all ten stocks in the instrument list', () => {
    expect(symbols).toHaveLength(10);
    expect(symbols.filter((symbol) => !findKiteInstrument(symbol))).toEqual([]);
  });
});
