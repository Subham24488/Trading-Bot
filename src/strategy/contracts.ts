import type { IndexOptionName } from '../instruments/kiteIndexUnderlyings.js';
import { buyClearsFeeTarget, estimateOptionsRoundTripCost } from '../llm/optionTradeCosts.js';
import { computeOptionGreeks } from '../options/greeksIv.js';
import { atmStrike } from '../options/nfoChain.js';
import type { DailyBar } from '../universe/types.js';
import type { OptionSide } from './indicators.js';
import type { StrategyParams } from './params.js';

export type ChainQuote = {
  symbol: string;
  index: IndexOptionName;
  side: OptionSide;
  strike: number;
  expiry: string;
  token: number;
  lotSize: number | null;
  ltp: number | null;
  bid: number | null;
  ask: number | null;
  oi: number;
  volume: number;
  /** Open-interest change since the first quote seen today; null on first sight. */
  oiChangeToday: number | null;
};

export type Moneyness = 'in the money' | 'at the money' | 'out of the money';

/** The chart's stop and target for the trade (spot terms), from chart.ts. */
export type TradePlanInput = {
  stopSpot: number;
  targetSpot: number;
  riskPoints: number;
  rewardPoints: number;
  /** Size of a normal 5-minute swing in index points. */
  atr: number;
};

/** What the chart's stop and target mean for one contract, per unit and per lot. */
export type ContractPlan = {
  stopSpot: number;
  targetSpot: number;
  riskPoints: number;
  rewardPoints: number;
  /** Bid the option should reach at the target, less its buy price (delta × points − spread). */
  rewardPerUnit: number;
  /** Bought at the ask, sold at the bid once the index reaches the stop (delta × points + spread). */
  riskPerUnit: number;
  /** Option price that ends the trade: buy price less `riskPerUnit`, on the ₹0.05 tick. */
  premiumStop: number;
  /** Buy price + the ₹ profit lock; once reached, the stop-loss order moves up (to the buy price). */
  lockPrice: number;
  /** Loss on 1 lot if sold at `premiumStop`, charges included. */
  maxLossInr: number;
  /** Profit on 1 lot if sold where the stop moves to once `lockPrice` is reached, after charges. */
  lockedProfitInr: number;
  /** Buy price + the ₹ take-profit; null when there is no take-profit. */
  targetPrice: number | null;
  /** Profit on 1 lot if sold at `targetPrice`, after charges. */
  targetProfitInr: number | null;
};

export type PlanRejectionCode = 'target-out-of-reach' | 'risk-too-wide';

export type ContractCandidate = {
  symbol: string;
  index: IndexOptionName;
  side: OptionSide;
  strike: number;
  expiry: string;
  token: number;
  lotSize: number;
  ltp: number;
  bid: number;
  ask: number;
  spreadPct: number;
  oi: number;
  volume: number;
  /** Absolute option delta (0–1). */
  delta: number;
  ivToHv: number | null;
  /** Strikes away from at-the-money; positive means a higher strike. */
  stepsFromAtm: number;
  moneyness: Moneyness;
  feeInr: number;
  /** Stop, target and money at risk from the chart; null when no chart plan was given. */
  plan: ContractPlan | null;
  rank: number;
};

/** `code` marks a contract that was liquid and fairly priced but failed the chart plan. */
export type CandidateRejection = { symbol: string; reason: string; code?: PlanRejectionCode };

/** Option prices move in ₹0.05 steps. */
export const TICK = 0.05;

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function formatRupees(value: number): string {
  return `₹${value.toFixed(2)}`;
}

/**
 * The fixed ₹ stop per unit: `stopLossInr`, widened to `stopLossAtrMultiple` normal 5-minute
 * swings of the index times the option's delta when that is larger, up to `stopLossAtrMaxInr`.
 */
export function fixedStopInr(
  delta: number,
  atr: number,
  params: Pick<StrategyParams, 'stopLossInr' | 'stopLossAtrMultiple' | 'stopLossAtrMaxInr'>,
): number {
  const base = params.stopLossInr;
  if (!(params.stopLossAtrMultiple > 0) || !(atr > 0) || !(delta > 0)) {
    return base;
  }
  const atrStop = params.stopLossAtrMultiple * atr * Math.abs(delta);
  return round2(Math.max(base, Math.min(atrStop, Math.max(base, params.stopLossAtrMaxInr))));
}

/**
 * The ₹ room check and the loss limit for one contract. The move the ₹ take-profit (or the ₹
 * profit lock without one) needs must be of normal size, and outside pullback mode the option
 * must also be able to gain it before the next level. The stop is fixed at `stopLossInr` below
 * the buy price; with `stopLossInr` 0 it comes from the chart stop and must stay within
 * `maxRiskPerUnitInr`.
 */
function planContract(
  row: { ask: number; bid: number; lotSize: number },
  delta: number,
  plan: TradePlanInput,
  params: StrategyParams,
): { plan: ContractPlan } | { code: PlanRejectionCode; reason: string } {
  const spread = row.ask - row.bid;
  const rewardPerUnit = delta * plan.rewardPoints - spread;
  const needed = params.takeProfitInr > 0 ? params.takeProfitInr : params.profitLockInr;
  // Pullback entries are bought just after the price turned at value, with the swing it came
  // from close ahead; only a dead market (the move below) stops them.
  if (params.entryMode !== 'pullback' && rewardPerUnit < needed) {
    return {
      code: 'target-out-of-reach',
      reason:
        `the next level is worth only about ${formatRupees(Math.max(rewardPerUnit, 0))} on it, ` +
        `short of the ₹${needed} target`,
    };
  }
  const pointsForTarget = (needed + spread) / delta;
  if (pointsForTarget > params.chart.maxTargetAtr * plan.atr) {
    return {
      code: 'target-out-of-reach',
      reason:
        `₹${needed} needs a ${Math.round(pointsForTarget)}-point move, more than ` +
        `${params.chart.maxTargetAtr} normal 5-minute swings`,
    };
  }
  const fixedStop = params.stopLossInr > 0;
  const riskPerUnit = fixedStop
    ? fixedStopInr(delta, plan.atr, params)
    : delta * plan.riskPoints + spread;
  if (!fixedStop && riskPerUnit > params.maxRiskPerUnitInr) {
    return {
      code: 'risk-too-wide',
      reason:
        `it would lose about ${formatRupees(riskPerUnit)} a unit at the chart stop, ` +
        `more than the ₹${params.maxRiskPerUnitInr} limit`,
    };
  }
  const widest = row.ask * (1 - params.stopLossPct / 100);
  // A fixed ₹ stop rounds up to the tick so the loss never exceeds it; a chart stop rounds down.
  const ticks = (row.ask - riskPerUnit) / TICK;
  const onTick = (fixedStop ? Math.ceil(ticks - 1e-6) : Math.floor(ticks + 1e-6)) * TICK;
  const premiumStop = round2(Math.max(widest, onTick));
  const lockPrice = round2(row.ask + params.profitLockInr);
  // Where the stop moves once the lock price is reached: the buy price (+ `profitLockStartInr`)
  // with the ratchet, the lock price itself without it.
  const keptPrice = round2(
    row.ask + (params.profitStepInr > 0 ? params.profitLockStartInr : params.profitLockInr),
  );
  const targetPrice = params.takeProfitInr > 0 ? round2(row.ask + params.takeProfitInr) : null;
  const atTarget =
    targetPrice === null
      ? null
      : estimateOptionsRoundTripCost({
          buyPremium: row.ask,
          sellPremium: targetPrice,
          quantity: row.lotSize,
        });
  const atStop = estimateOptionsRoundTripCost({
    buyPremium: row.ask,
    sellPremium: premiumStop,
    quantity: row.lotSize,
  });
  const atLock = estimateOptionsRoundTripCost({
    buyPremium: row.ask,
    sellPremium: keptPrice,
    quantity: row.lotSize,
  });
  return {
    plan: {
      stopSpot: round2(plan.stopSpot),
      targetSpot: round2(plan.targetSpot),
      riskPoints: round2(plan.riskPoints),
      rewardPoints: round2(plan.rewardPoints),
      rewardPerUnit: round2(rewardPerUnit),
      riskPerUnit: round2(riskPerUnit),
      premiumStop,
      lockPrice,
      maxLossInr: round2((row.ask - premiumStop) * row.lotSize + atStop.totalInr),
      lockedProfitInr: round2((keptPrice - row.ask) * row.lotSize - atLock.totalInr),
      targetPrice,
      targetProfitInr:
        targetPrice === null || atTarget === null
          ? null
          : round2((targetPrice - row.ask) * row.lotSize - atTarget.totalInr),
    },
  };
}

export function spreadPct(bid: number | null, ask: number | null): number | null {
  if (bid === null || ask === null || !(bid > 0) || ask < bid) {
    return null;
  }
  return ((ask - bid) / ((ask + bid) / 2)) * 100;
}

function moneynessOf(side: OptionSide, strike: number, atm: number): Moneyness {
  if (strike === atm) {
    return 'at the money';
  }
  const inTheMoney = side === 'CE' ? strike < atm : strike > atm;
  return inTheMoney ? 'in the money' : 'out of the money';
}

/**
 * Liquid, fairly priced contracts for the side the rules chose, best first: price nearest
 * `botTargetPremium` (cheaper first on a tie), or with it null the delta closest to
 * `targetDelta` within the strike and delta bands; then tightest spread, then deepest open
 * interest. With a chart `plan`, each contract also needs room for the ₹ profit lock and a loss
 * at the chart stop within the limit; those rejections carry a `code`.
 */
export function buildCandidates(
  input: {
    chain: readonly ChainQuote[];
    index: IndexOptionName;
    side: OptionSide;
    spot: number;
    step: number;
    todayYmd: string;
    indexDaily: readonly DailyBar[];
    plan?: TradePlanInput;
    /**
     * `delta` (the bot): any strike, ranked by how close its ask is to `botTargetPremium`; with
     * that null, strikes near `targetDelta` within `strikeBand` and the delta band. The fee
     * target and chart plan apply either way. `premium` (the VWAP rider): any strike, ranked by
     * how close its ask is to `rider.targetPremium`; the price, spread, interest and IV checks
     * still apply, the delta band, fee target and chart plan do not (the rider has its own stop
     * and exits).
     */
    rankBy?: 'delta' | 'premium';
  },
  params: StrategyParams,
): { candidates: ContractCandidate[]; rejected: CandidateRejection[] } {
  const atm = atmStrike(input.spot, input.step);
  const byPremium = input.rankBy === 'premium';
  // The ₹ price the pick should be nearest: the rider's, or the bot's; null ranks the bot by delta.
  const nearPremium = byPremium ? params.rider.targetPremium : params.botTargetPremium;
  const anyStrike = nearPremium !== null;
  const rejected: CandidateRejection[] = [];
  const accepted: Array<Omit<ContractCandidate, 'rank'>> = [];

  for (const row of input.chain) {
    if (row.index !== input.index || row.side !== input.side) {
      continue;
    }
    const stepsFromAtm = Math.round((row.strike - atm) / input.step);
    if (!anyStrike && Math.abs(stepsFromAtm) > params.strikeBand) {
      continue;
    }
    const reject = (reason: string) => rejected.push({ symbol: row.symbol, reason });
    if (row.lotSize === null) {
      reject('lot size unknown');
      continue;
    }
    if (row.ltp === null || row.bid === null || row.ask === null) {
      reject('no live buy and sell prices');
      continue;
    }
    if (row.ask < params.minPremium) {
      reject(`price below ₹${params.minPremium}`);
      continue;
    }
    const spread = spreadPct(row.bid, row.ask);
    if (spread === null || spread > params.maxSpreadPct) {
      reject('gap between buy and sell prices is too wide');
      continue;
    }
    if (row.oi < params.minOptionOi || row.volume <= 0) {
      reject('too little trading interest');
      continue;
    }
    const greeks = computeOptionGreeks({
      premium: row.ltp,
      spot: input.spot,
      strike: row.strike,
      expiryYmd: row.expiry,
      asOfYmd: input.todayYmd,
      side: row.side,
      indexDaily: input.indexDaily,
    });
    if (
      greeks.absDelta === null ||
      (!anyStrike && (greeks.absDelta < params.minDelta || greeks.absDelta > params.maxDelta))
    ) {
      reject('moves too little or too much with the index');
      continue;
    }
    if (greeks.ivHv !== null && greeks.ivHv > params.maxIvToHv) {
      reject('expensive compared with normal market swings');
      continue;
    }
    const clearsFees = buyClearsFeeTarget({
      premium: row.ask,
      quantity: row.lotSize,
      targetNetPnlPct: params.targetNetPnlPct,
    });
    if (!byPremium && !clearsFees) {
      reject('charges would eat the profit target');
      continue;
    }
    let plan: ContractPlan | null = null;
    if (input.plan && !byPremium) {
      const checked = planContract(
        { ask: row.ask, bid: row.bid, lotSize: row.lotSize },
        greeks.absDelta,
        input.plan,
        params,
      );
      if (!('plan' in checked)) {
        rejected.push({ symbol: row.symbol, reason: checked.reason, code: checked.code });
        continue;
      }
      plan = checked.plan;
    }
    const fees = estimateOptionsRoundTripCost({
      buyPremium: row.ask,
      sellPremium: row.ask * (1 + params.targetNetPnlPct / 100),
      quantity: row.lotSize,
    });
    accepted.push({
      symbol: row.symbol,
      index: row.index,
      side: row.side,
      strike: row.strike,
      expiry: row.expiry,
      token: row.token,
      lotSize: row.lotSize,
      ltp: row.ltp,
      bid: row.bid,
      ask: row.ask,
      spreadPct: Number(spread.toFixed(3)),
      oi: row.oi,
      volume: row.volume,
      delta: Number(greeks.absDelta.toFixed(3)),
      ivToHv: greeks.ivHv === null ? null : Number(greeks.ivHv.toFixed(3)),
      stepsFromAtm,
      moneyness: moneynessOf(row.side, row.strike, atm),
      feeInr: fees.totalInr,
      plan,
    });
  }

  const distance = (candidate: Omit<ContractCandidate, 'rank'>) =>
    nearPremium !== null
      ? Math.abs(candidate.ask - nearPremium)
      : Math.abs(candidate.delta - params.targetDelta);
  accepted.sort(
    (left, right) =>
      distance(left) - distance(right) ||
      (nearPremium !== null ? left.ask - right.ask : 0) ||
      left.spreadPct - right.spreadPct ||
      right.oi - left.oi,
  );
  return {
    candidates: accepted.map((candidate, index) => ({ ...candidate, rank: index + 1 })),
    rejected,
  };
}
