import { describe, expect, it } from 'vitest';

import { blackScholesPrice } from '../src/options/greeksIv.js';
import {
  chooseTradingExpiry,
  indexExpiries,
  nearestFuture,
  parseNfoIndexOptions,
} from '../src/options/nfoChain.js';
import { tradingDaysUntil } from '../src/strategy/clock.js';
import { estimateOptionsRoundTripCost } from '../src/llm/optionTradeCosts.js';
import {
  buildCandidates,
  type ChainQuote,
  type TradePlanInput,
  fixedStopInr,
} from '../src/strategy/contracts.js';
import { DEFAULT_STRATEGY, type StrategyParams } from '../src/strategy/params.js';
import { MOMENTUM_RULES } from './marketFixtures.js';

function callQuote(strike: number, overrides: Partial<ChainQuote> = {}): ChainQuote {
  const ltp = Number(blackScholesPrice(25_000, strike, 6 / 365, 0.065, 0.12, 'CE').toFixed(2));
  return {
    symbol: `NIFTY26OCT${strike}CE`,
    index: 'NIFTY',
    side: 'CE',
    strike,
    expiry: '2026-10-27',
    token: strike,
    lotSize: 65,
    ltp,
    bid: ltp - 0.1,
    ask: ltp + 0.1,
    oi: 2_000_000,
    volume: 40_000,
    oiChangeToday: null,
    ...overrides,
  };
}

function candidatesFor(
  chain: ChainQuote[],
  params: StrategyParams = DEFAULT_STRATEGY,
  plan?: TradePlanInput,
) {
  return buildCandidates(
    {
      chain,
      index: 'NIFTY',
      side: 'CE',
      spot: 25_000,
      step: 50,
      todayYmd: '2026-10-21',
      indexDaily: [],
      ...(plan ? { plan } : {}),
    },
    params,
  );
}

const nearMoney = () => [24_900, 24_950, 25_000, 25_050, 25_100].map((strike) => callQuote(strike));
/** The bot's pick before 2026-12-09: the strike closest to delta 0.40 within ±2 strikes. */
const DELTA_PICK: StrategyParams = { ...DEFAULT_STRATEGY, botTargetPremium: null };

describe('expiry and futures selection', () => {
  it('can skip a contract that expires today', () => {
    expect(chooseTradingExpiry(['2026-10-28', '2026-10-21'], '2026-10-21')).toBe('2026-10-21');
    expect(chooseTradingExpiry(['2026-10-28', '2026-10-21'], '2026-10-21', 1)).toBe('2026-10-28');
  });

  it('counts trading days without weekends and market holidays', () => {
    // Fri 20 Nov to Mon 23 Nov is one trading day; Tue 24 Nov is a holiday.
    expect(tradingDaysUntil('2026-11-20', '2026-11-23')).toBe(1);
    expect(tradingDaysUntil('2026-11-23', '2026-11-25')).toBe(1);
    expect(tradingDaysUntil('2026-11-16', '2026-11-16')).toBe(0);
  });

  it('uses next week from the day before expiry: at least 2 trading days away', () => {
    // The exchange lists Mon 23 Nov because Tue 24 Nov is a holiday.
    const expiries = ['2026-11-17', '2026-11-23', '2026-12-01'];
    const expiryOn = (day: string) => chooseTradingExpiry(expiries, day, 2);
    expect(expiryOn('2026-11-13')).toBe('2026-11-17');
    expect(expiryOn('2026-11-16')).toBe('2026-11-23');
    expect(expiryOn('2026-11-17')).toBe('2026-11-23');
    expect(expiryOn('2026-11-19')).toBe('2026-11-23');
    expect(expiryOn('2026-11-20')).toBe('2026-12-01');
    expect(expiryOn('2026-11-23')).toBe('2026-12-01');
  });

  it("reads each index's own expiry dates from the listed contracts", () => {
    const option = (name: string, expiry: string, token: number) => ({
      instrument_token: token,
      tradingsymbol: `${name}${token}CE`,
      name,
      expiry,
      strike: 25_000,
      instrument_type: 'CE',
      lot_size: 65,
    });
    // NIFTY has weekly expiries; BANKNIFTY only the monthly one.
    const contracts = parseNfoIndexOptions([
      option('NIFTY', '2026-11-17', 1),
      option('NIFTY', '2026-11-23', 2),
      option('BANKNIFTY', '2026-11-23', 3),
      option('BANKNIFTY', '2026-12-29', 4),
    ]);
    expect(indexExpiries(contracts, ['NIFTY', 'BANKNIFTY'], '2026-11-17', 2)).toEqual([
      { index: 'NIFTY', nextExpiry: '2026-11-17', expiryToday: true, tradingExpiry: '2026-11-23' },
      {
        index: 'BANKNIFTY',
        nextExpiry: '2026-11-23',
        expiryToday: false,
        tradingExpiry: '2026-11-23',
      },
    ]);
    // Mon 23 Nov is expiry day for both, taken from the list, not from the weekday.
    expect(
      indexExpiries(contracts, ['NIFTY', 'BANKNIFTY'], '2026-11-23', 2).map(
        (item) => item.expiryToday,
      ),
    ).toEqual([true, true]);
  });

  it('finds the nearest future and reads lot sizes from the instrument dump', () => {
    const rows = [
      {
        instrument_token: 1,
        tradingsymbol: 'NIFTY26OCTFUT',
        name: 'NIFTY',
        expiry: '2026-10-27',
        instrument_type: 'FUT',
        lot_size: 65,
      },
      {
        instrument_token: 2,
        tradingsymbol: 'NIFTY26NOVFUT',
        name: 'NIFTY',
        expiry: '2026-11-24',
        instrument_type: 'FUT',
        lot_size: 65,
      },
      {
        instrument_token: 3,
        tradingsymbol: 'CRUDEOILM26NOVFUT',
        name: 'CRUDEOILM',
        expiry: '2026-11-18',
        instrument_type: 'FUT',
      },
      {
        instrument_token: 4,
        tradingsymbol: 'NIFTY26OCT25000CE',
        name: 'NIFTY',
        expiry: '2026-10-27',
        strike: 25_000,
        instrument_type: 'CE',
        lot_size: '65',
      },
    ];
    expect(nearestFuture(rows, 'NIFTY', '2026-10-21')).toMatchObject({
      tradingsymbol: 'NIFTY26OCTFUT',
      lotSize: 65,
    });
    expect(nearestFuture(rows, 'NIFTY', '2026-10-27', 1)?.tradingsymbol).toBe('NIFTY26NOVFUT');
    expect(nearestFuture(rows, 'CRUDEOIL', '2026-10-21')).toBeNull();
    expect(parseNfoIndexOptions(rows)).toEqual([
      expect.objectContaining({ tradingsymbol: 'NIFTY26OCT25000CE', lotSize: 65 }),
    ]);
  });
});

/**
 * 21 daily closes that alternate up and down by the same move, so the index's normal swings
 * (20-day historical volatility) come out at `hv` a year.
 */
function dailyWithSwings(hv: number) {
  const move = hv / (Math.sqrt(252) * Math.sqrt(20 / 19));
  let close = 25_000;
  return Array.from({ length: 21 }, (_, day) => {
    if (day > 0) {
      close *= Math.exp(day % 2 === 0 ? move : -move);
    }
    const d = `2026-09-${String(day + 1).padStart(2, '0')}`;
    return { d, o: close, h: close, l: close, c: close, v: 0 };
  });
}

describe('buildCandidates', () => {
  it('buys options up to 1.8× normal market swings, and skips dearer ones', () => {
    // The chain is priced at 12% volatility: 1.6× swings of 7.5%, 2.0× swings of 6%.
    const chain = nearMoney();
    const build = (hv: number, params: StrategyParams = DEFAULT_STRATEGY) =>
      buildCandidates(
        {
          chain,
          index: 'NIFTY',
          side: 'CE',
          spot: 25_000,
          step: 50,
          todayYmd: '2026-10-21',
          indexDaily: dailyWithSwings(hv),
        },
        params,
      );
    expect(DEFAULT_STRATEGY.maxIvToHv).toBe(1.8);
    const fair = build(0.075);
    expect(fair.candidates.length).toBeGreaterThan(0);
    expect(fair.candidates[0]?.ivToHv).toBeGreaterThan(1.5);
    expect(fair.candidates[0]?.ivToHv).toBeLessThan(1.7);
    // The limit before 2026-11-23 skipped the same options.
    expect(build(0.075, { ...DEFAULT_STRATEGY, maxIvToHv: 1.4 }).candidates).toEqual([]);
    const dear = build(0.06);
    expect(dear.candidates).toEqual([]);
    expect(dear.rejected.map((item) => item.reason)).toContain(
      'expensive compared with normal market swings',
    );
  });

  it('keeps liquid, fairly priced strikes near the money, at-the-money first under the earlier rules', () => {
    const { candidates, rejected } = candidatesFor(
      [
        callQuote(24_850),
        callQuote(24_900),
        callQuote(24_950, { bid: 150, ask: 160 }),
        callQuote(25_000),
        callQuote(25_050, { oi: 500 }),
        callQuote(25_100),
      ],
      MOMENTUM_RULES,
    );
    expect(candidates[0]).toMatchObject({
      symbol: 'NIFTY26OCT25000CE',
      moneyness: 'at the money',
      rank: 1,
    });
    expect(candidates.map((candidate) => candidate.symbol)).not.toContain('NIFTY26OCT24850CE');
    expect(
      candidates.every((candidate) => candidate.delta >= 0.35 && candidate.delta <= 0.65),
    ).toBe(true);
    expect(rejected).toEqual(
      expect.arrayContaining([
        { symbol: 'NIFTY26OCT24950CE', reason: 'gap between buy and sell prices is too wide' },
        { symbol: 'NIFTY26OCT25050CE', reason: 'too little trading interest' },
      ]),
    );
  });
});

// The plain ₹10 stop, without the ATR widening added on 2026-12-24.
const PLAIN_STOP: StrategyParams = { ...DEFAULT_STRATEGY, stopLossAtrMultiple: 0 };

describe('the ₹10 stop widened to 1.2 normal swings × delta (2026-12-24, off by default)', () => {
  const ATR_STOP: StrategyParams = { ...DEFAULT_STRATEGY, stopLossAtrMultiple: 1.2 };

  const plan: TradePlanInput = {
    stopSpot: 24_980,
    targetSpot: 25_080,
    riskPoints: 20,
    rewardPoints: 80,
    atr: 15,
  };

  it('never goes under ₹10 or over ₹20, and is ₹10 with the multiple at 0', () => {
    expect(DEFAULT_STRATEGY.stopLossAtrMultiple).toBe(0);
    expect(fixedStopInr(0.5, 10, ATR_STOP)).toBe(10);
    expect(fixedStopInr(0.6, 25, ATR_STOP)).toBe(18);
    expect(fixedStopInr(0.7, 40, ATR_STOP)).toBe(20);
    expect(fixedStopInr(0.6, 25, PLAIN_STOP)).toBe(10);
    expect(fixedStopInr(0.6, 0, ATR_STOP)).toBe(10);
  });

  it('puts the stop that far under the buy price, and still moves it to the buy price at ₹10 over it', () => {
    const swingy = { ...plan, atr: 25 };
    const { candidates } = candidatesFor(nearMoney(), ATR_STOP, swingy);
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      const stopped = candidate.plan!;
      const expected = fixedStopInr(candidate.delta, swingy.atr, ATR_STOP);
      // `delta` on the candidate is rounded, so allow a paisa or two.
      expect(Math.abs(stopped.riskPerUnit - expected)).toBeLessThan(0.05);
      expect(stopped.riskPerUnit).toBeGreaterThan(10);
      expect(candidate.ask - stopped.premiumStop).toBeLessThanOrEqual(stopped.riskPerUnit + 1e-9);
      expect(candidate.ask - stopped.premiumStop).toBeGreaterThan(
        stopped.riskPerUnit - 0.05 - 1e-9,
      );
      expect(stopped.lockPrice).toBeCloseTo(candidate.ask + 10, 2);
    }
  });
});

describe('contract plans with the fixed ₹10 stop and ₹15 target', () => {
  const plan: TradePlanInput = {
    stopSpot: 24_980,
    targetSpot: 25_080,
    riskPoints: 20,
    rewardPoints: 80,
    atr: 15,
  };

  it('with the ₹300 pick off, ranks the strike with delta nearest 0.40 first: one strike out of the money', () => {
    const { candidates } = candidatesFor(nearMoney(), DELTA_PICK, plan);
    expect(candidates[0]).toMatchObject({
      symbol: 'NIFTY26OCT25100CE',
      moneyness: 'out of the money',
    });
    expect(candidates[0]!.delta).toBeGreaterThan(0.38);
    expect(candidates[0]!.delta).toBeLessThan(0.46);
  });

  it('puts the stop ₹10 under the buy price on the tick, moves it to the buy price at ₹10 over it, and has no target', () => {
    const { candidates } = candidatesFor(nearMoney(), PLAIN_STOP, plan);
    for (const candidate of candidates) {
      const stopped = candidate.plan!;
      // Rounded up to the ₹0.05 tick, so the loss is at most ₹10.
      expect(candidate.ask - stopped.premiumStop).toBeLessThanOrEqual(10 + 1e-9);
      expect(candidate.ask - stopped.premiumStop).toBeGreaterThan(9.95 - 1e-9);
      expect(Math.round(stopped.premiumStop * 20)).toBeCloseTo(stopped.premiumStop * 20, 6);
      expect(stopped.riskPerUnit).toBe(10);
      expect(stopped.targetPrice).toBeNull();
      expect(stopped.lockPrice).toBeCloseTo(candidate.ask + 10, 2);
      const atStop = estimateOptionsRoundTripCost({
        buyPremium: candidate.ask,
        sellPremium: stopped.premiumStop,
        quantity: 65,
      });
      expect(stopped.maxLossInr).toBeCloseTo(
        (candidate.ask - stopped.premiumStop) * 65 + atStop.totalInr,
        1,
      );
      expect(stopped.targetProfitInr).toBeNull();
      // Once ₹10 up, the stop-loss order moves to the buy price: sold there, only the charges are lost.
      const atBuyPrice = estimateOptionsRoundTripCost({
        buyPremium: candidate.ask,
        sellPremium: candidate.ask,
        quantity: 65,
      });
      expect(stopped.lockedProfitInr).toBeCloseTo(-atBuyPrice.totalInr, 1);
    }
  });

  it('needs a normal-sized move for ₹15; a near level or a far chart stop no longer rejects', () => {
    // Pullback entries: 13 points to the next level is fine (the 11-13 winners went through).
    const near = candidatesFor(nearMoney(), DEFAULT_STRATEGY, { ...plan, rewardPoints: 13 });
    expect(near.candidates.length).toBeGreaterThan(0);
    // The earlier vote-led rules still want room: 30 points is about ₹13, short of ₹15.
    const momentumTarget = { ...MOMENTUM_RULES, takeProfitInr: 15 };
    const short = candidatesFor(nearMoney(), momentumTarget, { ...plan, rewardPoints: 30 });
    expect(short.rejected.find((item) => item.symbol === 'NIFTY26OCT25100CE')).toMatchObject({
      code: 'target-out-of-reach',
      reason: expect.stringContaining('short of the ₹15 target'),
    });
    // A dead market: the ₹10 lock needs ~24 points, more than 3 swings of 7.
    const quiet = candidatesFor(nearMoney(), DEFAULT_STRATEGY, { ...plan, atr: 7 });
    expect(quiet.rejected.find((item) => item.symbol === 'NIFTY26OCT25100CE')).toMatchObject({
      code: 'target-out-of-reach',
      reason: expect.stringContaining('normal 5-minute swings'),
    });
    // A 60-point chart stop is beyond the ₹15 limit under the earlier rules, but not with ₹10.
    const far = { ...plan, riskPoints: 60 };
    expect(candidatesFor(nearMoney(), DEFAULT_STRATEGY, far).candidates.length).toBeGreaterThan(0);
    expect(candidatesFor(nearMoney(), MOMENTUM_RULES, far).rejected[0]).toMatchObject({
      code: 'risk-too-wide',
    });
  });
});

describe('VWAP rider contracts (rankBy premium)', () => {
  const byPremium = (chain: ChainQuote[], plan?: TradePlanInput) =>
    buildCandidates(
      {
        chain,
        index: 'NIFTY',
        side: 'CE',
        spot: 25_000,
        step: 50,
        todayYmd: '2026-10-21',
        indexDaily: [],
        rankBy: 'premium',
        ...(plan ? { plan } : {}),
      },
      DEFAULT_STRATEGY,
    );
  const wide = () =>
    [24_700, 24_800, 24_850, 24_900, 25_000, 25_100, 25_300].map((strike) => callQuote(strike));

  it('ranks by the ask nearest the rider’s target price, beyond the bot’s strike band and delta range', () => {
    const { candidates } = byPremium(wide());
    const asks = candidates.map((item) => item.ask);
    const gaps = asks.map((ask) => Math.abs(ask - DEFAULT_STRATEGY.rider.targetPremium));
    expect(gaps).toEqual([...gaps].sort((left, right) => left - right));
    // 24,700 is 6 strikes in the money, outside the bot's ±2 band, and still a candidate.
    expect(candidates.map((item) => item.strike)).toContain(24_700);
    expect(candidatesFor(wide(), DELTA_PICK).candidates.map((item) => item.strike)).not.toContain(
      24_700,
    );
  });

  it('still rejects a wide spread or thin trading, and makes no chart plan', () => {
    const chain = [
      callQuote(24_850, { bid: 180, ask: 200 }),
      callQuote(24_900, { oi: 100 }),
      callQuote(24_950),
    ];
    const plan: TradePlanInput = {
      stopSpot: 24_950,
      targetSpot: 25_100,
      riskPoints: 50,
      rewardPoints: 100,
      atr: 20,
    };
    const { candidates } = byPremium(chain, plan);
    expect(candidates.map((item) => item.strike)).toEqual([24_950]);
    expect(candidates[0]?.plan).toBeNull();
  });
});

describe("the bot's pick nearest ₹300 (2026-12-09)", () => {
  const plan: TradePlanInput = {
    stopSpot: 24_980,
    targetSpot: 25_080,
    riskPoints: 20,
    rewardPoints: 80,
    atr: 15,
  };
  // Calls from 6 strikes in the money to 6 out; 24,800 CE costs about ₹292.
  const wide = () =>
    [24_700, 24_800, 24_850, 24_900, 25_000, 25_100, 25_300].map((strike) => callQuote(strike));

  it('buys the option priced nearest ₹300, even outside ±2 strikes and the delta range', () => {
    expect(DEFAULT_STRATEGY.botTargetPremium).toBe(300);
    const { candidates } = candidatesFor(wide(), DEFAULT_STRATEGY, plan);
    expect(candidates[0]).toMatchObject({
      symbol: 'NIFTY26OCT24800CE',
      moneyness: 'in the money',
      rank: 1,
    });
    expect(candidates[0]!.stepsFromAtm).toBe(-4);
    const gaps = candidates.map((item) => Math.abs(item.ask - 300));
    expect(gaps).toEqual([...gaps].sort((left, right) => left - right));
    // The delta pick would have bought 25,100 CE, one strike out of the money, at about ₹120.
    expect(candidatesFor(wide(), DELTA_PICK, plan).candidates[0]?.symbol).toBe('NIFTY26OCT25100CE');
  });

  it('keeps the ₹10 stop and the profit-lock room check, unlike the rider', () => {
    const { candidates } = candidatesFor(wide(), PLAIN_STOP, plan);
    expect(candidates[0]?.plan).toMatchObject({ riskPerUnit: 10 });
    // A dead market: 3-point swings cannot give the ₹10 lock, so the bot buys nothing; the rider
    // has no such check.
    const quiet = { ...plan, atr: 3 };
    const bot = candidatesFor(wide(), DEFAULT_STRATEGY, quiet);
    expect(bot.candidates).toEqual([]);
    expect(bot.rejected.every((item) => item.code === 'target-out-of-reach')).toBe(true);
    const rider = buildCandidates(
      {
        chain: wide(),
        index: 'NIFTY',
        side: 'CE',
        spot: 25_000,
        step: 50,
        todayYmd: '2026-10-21',
        indexDaily: [],
        rankBy: 'premium',
        plan: quiet,
      },
      DEFAULT_STRATEGY,
    );
    expect(rider.candidates.length).toBeGreaterThan(0);
  });

  it('still rejects a wide spread or thin trading before looking at the price', () => {
    const chain = [
      callQuote(24_800, { bid: 280, ask: 300 }),
      callQuote(24_850, { oi: 100 }),
      callQuote(24_900),
    ];
    const { candidates, rejected } = candidatesFor(chain, DEFAULT_STRATEGY, plan);
    expect(candidates.map((item) => item.strike)).toEqual([24_900]);
    expect(rejected).toEqual(
      expect.arrayContaining([
        { symbol: 'NIFTY26OCT24800CE', reason: 'gap between buy and sell prices is too wide' },
        { symbol: 'NIFTY26OCT24850CE', reason: 'too little trading interest' },
      ]),
    );
  });
});
