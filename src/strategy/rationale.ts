import { estimateOptionsRoundTripCost } from '../llm/optionTradeCosts.js';
import { levelSellSpot, type LevelTarget } from './analystLevelExit.js';
import type { LevelKind } from './chart.js';
import { formatClockTime, formatIstTime, minutesBetween } from './clock.js';
import { fixedStopInr, type ContractCandidate, type ContractPlan } from './contracts.js';
import {
  isRiderTrade,
  riderLockPrice,
  levelRoomPct,
  profitFloor,
  profitLockLevelInr,
  stopReason,
  stopTriggerPrice,
  type ExitReason,
  type GateId,
  type Leaning,
  type OpenPosition,
} from './decisionEngine.js';
import { pctChange, type CandlePatternName, type OptionSide } from './indicators.js';
import type { StrategyParams } from './params.js';
import type { IndexReading } from './signals.js';
import type { WaitingReversal } from './turnLevels.js';
import {
  inRiderMinHold,
  riderExtraChecks,
  riderHoldEndsAt,
  type RiderStrongDayReason,
} from './vwapRider.js';
import type { Zone, ZoneDecision } from './zoneReversal.js';

/** Plain-English rationale stored in the `rationale` column; technical detail lives in the snapshot. */
export const RATIONALE_MAX_CHARS = 1200;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const rupees = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const wholeNumber = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

export function formatInr(value: number): string {
  return `₹${rupees.format(value)}`;
}

export function formatSignedInr(value: number): string {
  return `${value < 0 ? '−' : '+'}${formatInr(Math.abs(value))}`;
}

function formatPct(value: number): string {
  return `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(1)}%`;
}

export function formatExpiry(ymd: string): string {
  const [, month, day] = ymd.split('-').map(Number);
  return `${day} ${MONTHS[(month ?? 1) - 1]}`;
}

/** Caps a rationale at `RATIONALE_MAX_CHARS`; a `tail` is always kept whole, at the end. */
function finish(text: string, tail = ''): string {
  const room = RATIONALE_MAX_CHARS - tail.length;
  return (text.length <= room ? text : `${text.slice(0, room - 1)}…`) + tail;
}

function joinReasons(reasons: readonly string[]): string {
  return reasons.join('; ');
}

/** "NIFTY 25,000 Call (expires 28 Oct)"; falls back to the trading symbol without a strike. */
export function describeContract(input: {
  symbol: string;
  index: string;
  side: OptionSide;
  strike: number | null;
  expiry: string | null;
}): string {
  if (input.strike === null) {
    return input.symbol;
  }
  const kind = input.side === 'CE' ? 'Call' : 'Put';
  const expiry = input.expiry ? ` (expires ${formatExpiry(input.expiry)})` : '';
  return `${input.index} ${wholeNumber.format(input.strike)} ${kind}${expiry}`;
}

function supportingReasons(reading: IndexReading, side: OptionSide, limit = 4): string[] {
  const direction = side === 'CE' ? 1 : -1;
  return reading.signals
    .filter((signal) => signal.vote === direction)
    .slice(0, limit)
    .map((signal) => signal.plain);
}

const GATE_TEXT: Record<GateId, (params: StrategyParams) => string> = {
  'entry-window': (p) =>
    `new trades are only opened between ${formatClockTime(p.entryStartMinute)} and ${formatClockTime(p.lastEntryMinute)}` +
    (p.entryBreak === null
      ? ''
      : `, with a break from ${formatClockTime(p.entryBreak.fromMinute)} to ${formatClockTime(p.entryBreak.untilMinute)}`),
  'daily-trade-limit': (p) => `we already made the maximum of ${p.maxTradesPerDay} trades today`,
  'daily-loss-limit': (p) =>
    `we already had ${p.maxLosingTradesPerDay} losing trades today, so we stop for the day to protect capital`,
  cooldown: (p) =>
    `we closed a trade less than ${p.cooldownMinutes} minutes ago and wait before trading again`,
  'data-missing': () => 'some market data we rely on was not available',
  'expiry-day-cutoff': (p) =>
    `today is an expiry day${p.expiryDayLastEntryMinute === null ? '' : ` and it is past ${formatClockTime(p.expiryDayLastEntryMinute)}`}, when prices often get stuck near popular levels`,
  'against-day-average': (p) =>
    `we buy calls only while the index is above its ${p.trendAverageDays}-day average price and puts only while it is below, and it is on the other side`,
  'weak-signal': (p) =>
    `the signals are not strong enough (we need at least ${p.minEntryScore} of 8 pointing the same way)`,
  'trend-disagrees': () =>
    "the price is not clearly moving one way against today's average price and the short-term trend",
  'too-many-opposing': (p) =>
    p.entryMode === 'pullback'
      ? 'the wider market (big traders in futures, option sellers, large stocks or global mood) points the other way'
      : 'too many signals point the other way',
  chasing: () => 'the move has already run too far, too fast, and buying now would be chasing it',
  'opposite-candle': () => 'the last 5-minute candle pushed strongly the other way',
  'fifteen-minute-candle-against': () => 'the last 15-minute candle pointed the other way',
  'fear-spike': (p) =>
    `the fear index (India VIX) has jumped ${p.maxVixRiseForCallsPct}% or more, which makes calls risky`,
  'high-news': (p) =>
    `major market-moving news came out in the last ${p.newsLookbackMinutes} minutes`,
  'near-big-level': () =>
    'the price is right next to a level that many option sellers are betting it will not cross',
  'no-liquid-contract': () =>
    'no option passed our checks for price, trading costs and how easily it can be bought and sold',
  'low-reward': (p) =>
    `the next level where the price may turn back is too close: the possible gain is less than ${p.chart.minRewardToRisk}× the loss at our stop`,
  'day-in-profit': (p) =>
    `today's closed trades are already ${p.dayProfitLockInr !== null && p.dayProfitLockInr > 0 ? `up more than ${formatInr(p.dayProfitLockInr)}` : 'in profit'}, so we stop for the day to keep it`,
  'no-candle-confirmation': (p) =>
    `the last 5-minute candle did not confirm the move (we wait for one that closes strongly past the candle before it${p.entryMode === 'pullback' ? '' : ', on at least the usual volume'})`,
  'near-chart-level': () =>
    'the price is right at a level where it turned back before, so we wait for a clear break through it',
  'chart-trend-disagrees': () =>
    "the chart's bigger picture points the other way (the 15-minute trend or the run of highs and lows)",
  'target-out-of-reach': (p) =>
    `no option could gain ₹${p.takeProfitInr > 0 ? p.takeProfitInr : p.profitLockInr} before the next level where the price may turn back`,
  'risk-too-wide': (p) =>
    `the stop the chart calls for is too far away: the loss there would be more than ₹${p.maxRiskPerUnitInr} a unit`,
  'signals-disagree': (p) =>
    `the 8 market signals lean the other way (we need at least ${p.minAgreeingScore} more pointing with the trade)`,
  'no-pullback': () =>
    "we buy only in a clear 15-minute trend once the price has come back to its average (today's average price or the 21-candle average), and it has not",
  'no-clear-trend': () =>
    'the 15-minute trend is flat, neither rising nor falling, so there is no side to trade',
};

/** Where a target level comes from, in everyday words. */
const LEVEL_TEXT: Record<LevelKind, string> = {
  'swing-high': 'a recent high where it turned back',
  'swing-low': 'a recent low where it turned back',
  'previous-high': "yesterday's high",
  'previous-low': "yesterday's low",
  'previous-close': "yesterday's close",
  'day-high': "today's high",
  'day-low': "today's low",
  'opening-high': "the first 15 minutes' high",
  'opening-low': "the first 15 minutes' low",
  'hour-high': "the last hour's high",
  'hour-low': "the last hour's low",
  'call-wall': 'where many option sellers bet it will not cross',
  'put-wall': 'where many option sellers bet it will not cross',
  projection: 'two normal 5-minute swings, with no level in the way',
};

/** Candle patterns that confirm a trade, in everyday words. */
const PATTERN_TEXT: Partial<Record<CandlePatternName, string>> = {
  bullish_engulfing: 'an up candle that swallowed the drop before it',
  bearish_engulfing: 'a down candle that swallowed the rise before it',
  morning_star: 'a three-candle turn upward',
  evening_star: 'a three-candle turn downward',
  piercing: 'an up candle that won back over half of the drop before it',
  dark_cloud: 'a down candle that gave back over half of the rise before it',
  hammer: 'a candle that dipped after a fall and recovered to close high',
  shooting_star: 'a candle that spiked after a rise and fell back to close low',
  bull_marubozu: 'a strong up candle with almost no pullback',
  bear_marubozu: 'a strong down candle with almost no bounce',
  three_bar_push_up: 'three rising closes in a row',
  three_bar_push_down: 'three falling closes in a row',
};

/**
 * "Chart: the last 5-minute candles show …; the 15-minute trend agrees." In pullback mode:
 * "Chart: the 15-minute trend is down; the last …", and with `requirePullback` "…and NIFTY came
 * back to its average price; the last …". Empty without a chart.
 */
function chartText(reading: IndexReading, side: OptionSide, params: StrategyParams): string {
  const chart = reading.chart;
  if (!chart) {
    return '';
  }
  const up = side === 'CE';
  const trigger = reading.trendDayEntry?.side === side ? reading.trendDayEntry.trigger : null;
  if (trigger && reading.trendDay) {
    return (
      `Chart: today is a trend day ${up ? 'upward' : 'downward'} (flagged at ` +
      `${formatClockTime(reading.trendDay.flaggedAtMinute)}, ${reading.trendDay.reasons.length} of 5 checks agree); ` +
      `${trigger.reason}, so we bought without waiting for a pullback. `
    );
  }
  const { candle } = chart;
  const pattern = candle.side === side ? PATTERN_TEXT[candle.pattern] : undefined;
  const shape = pattern
    ? `candles show ${pattern}`
    : `candle closed near its ${up ? 'high' : 'low'}, ${up ? 'above' : 'below'} the candle before`;
  if (params.entryMode === 'pullback' && !params.requirePullback) {
    return (
      `Chart: the 15-minute trend is ${up ? 'up' : 'down'}; the last 5-minute ${shape}, ` +
      `moving ${up ? 'up' : 'down'} with it. `
    );
  }
  if (params.entryMode === 'pullback') {
    const shallow = reading.trendDayEntry?.side === side ? reading.trendDayEntry.shallowPullback : null;
    if (shallow && (chart.valueGapAtr ?? Infinity) > params.chart.maxValueGapAtr) {
      return (
        `Chart: today is a trend day ${up ? 'upward' : 'downward'}, and ${reading.index} ${shallow} instead of coming ` +
        `all the way back to its average price; the last 5-minute ${shape}, turning ${up ? 'up' : 'down'} again. `
      );
    }
    return (
      `Chart: the 15-minute trend is ${up ? 'up' : 'down'} and ${reading.index} came back to its ` +
      `average price; the last 5-minute ${shape}, turning ${up ? 'up' : 'down'} again. `
    );
  }
  const volume =
    candle.volumeRatio === null
      ? ''
      : ` on ${candle.volumeRatio.toFixed(1)}× the usual volume for the time of day`;
  const trend = chart.higherTrend === (up ? 'up' : 'down') ? '; the 15-minute trend agrees' : '';
  return `Chart: the last 5-minute ${shape}${volume}${trend}. `;
}

/** Where a profit lock keeps the trade: "the buy price, ₹120.20" or "₹125.20 (₹5 above the buy price)". */
function lockedAtText(entryPrice: number, level: number): string {
  return level === 0
    ? `the buy price, ${formatInr(entryPrice)}`
    : `${formatInr(entryPrice + level)} (₹${level} above the buy price)`;
}

/** Stop, target and profit lock of a BUY made from a chart plan. */
function planText(input: {
  candidate: ContractCandidate;
  plan: ContractPlan;
  targetKind: LevelKind;
  rewardToRisk: number;
  params: StrategyParams;
  /** The level a trend-day breakout broke, when the stop sits just beyond it. */
  brokenLevelName?: string;
}): string {
  const { candidate, plan, params } = input;
  const up = candidate.side === 'CE';
  const target =
    input.targetKind === 'projection'
      ? `Nothing on the chart stands in the way up to ${wholeNumber.format(plan.targetSpot)} (${LEVEL_TEXT.projection})`
      : `Next level: ${wholeNumber.format(plan.targetSpot)} (${LEVEL_TEXT[input.targetKind]})`;
  const indexStop =
    `${candidate.index} ${up ? 'falls below' : 'rises above'} ${wholeNumber.format(plan.stopSpot)} ` +
    (input.brokenLevelName
      ? `(just ${up ? 'under' : 'over'} ${input.brokenLevelName}, the level it broke)`
      : `(${up ? 'under the low' : 'over the high'} of the last two 5-minute candles)`);
  const loss = `a planned loss of about ${formatInr(plan.maxLossInr)} on 1 lot after charges`;
  const fixedStop = fixedStopInr(candidate, params) > 0;
  const stopPoints = Math.round((candidate.ask - plan.premiumStop) / candidate.delta);
  const stop = fixedStop
    ? `Plan: a stop-loss order sells if the option trades at ${formatInr(plan.premiumStop)} ` +
      `(about ${stopPoints} ${candidate.index} points away), ${loss}, or we sell earlier if ${indexStop}. `
    : `Plan: sell if ${indexStop}; a stop-loss order sells if the option trades at ${formatInr(plan.premiumStop)}, ${loss}. `;
  const room =
    `${target}, ${Math.round(plan.rewardPoints)} points away, worth about ${formatInr(plan.rewardPerUnit)} ` +
    `on this option${fixedStop ? '' : ` (${input.rewardToRisk.toFixed(1)}× the risk)`}. `;
  const lock =
    `${formatInr(plan.lockPrice)} (₹${params.profitLockInr} above the buy price), the exit moves up to ` +
    formatInr(plan.lockPrice);
  const profit =
    plan.targetPrice !== null
      ? `Take profit at ${formatInr(plan.targetPrice)} (₹${params.takeProfitInr} above the buy price), about ` +
        `${formatInr(plan.targetProfitInr ?? 0)} after charges; once it reaches ${lock}. `
      : params.profitStepInr > 0
        ? `Once it reaches ${formatInr(plan.lockPrice)} (₹${params.profitLockInr} above the buy price), the stop-loss order moves up to ` +
          `${lockedAtText(plan.lockPrice - params.profitLockInr, params.profitLockStartInr)} ` +
          `(about ${formatSignedInr(plan.lockedProfitInr)} after charges), then ₹${params.profitStepInr} higher for every ` +
          `further ₹${params.profitStepInr} gain; it is never sold at a target. `
        : `Once it reaches ${lock}, locking about ${formatInr(plan.lockedProfitInr)} after charges; bigger gains keep ` +
          'a growing share. ';
  return `${stop}${room}${profit}Sell by ${formatClockTime(params.squareOffMinute)} at the latest.`;
}

/** " or if NIFTY falls to 24,963 (0.15% against us)"; empty when the entry spot is unknown. */
function indexStopText(
  index: string,
  side: OptionSide,
  spot: number | null,
  params: StrategyParams,
): string {
  if (spot === null) {
    return '';
  }
  const against = side === 'CE' ? -1 : 1;
  return (
    ` or if ${index} ${against > 0 ? 'rises' : 'falls'} to ` +
    `${wholeNumber.format(spot * (1 + (against * params.indexStopPct) / 100))} ` +
    `(${params.indexStopPct}% against us)`
  );
}

/** Room to the next big option level, stated as the reward side of the trade; empty when unknown. */
function roomText(reading: IndexReading, side: OptionSide, params: StrategyParams): string {
  const room = levelRoomPct(reading, side);
  const wall = side === 'CE' ? reading.callWall : reading.putWall;
  if (room === null || wall === null) {
    return '';
  }
  return (
    `${reading.index} has room to ${side === 'CE' ? 'rise' : 'fall'} to ${wholeNumber.format(wall)} ` +
    `(${room.toFixed(2)}% away) before a level many option sellers are betting it will not cross, ` +
    `at least ${params.minRewardToRisk}× the ${params.indexStopPct}% loss limit. `
  );
}

export function describeGate(gate: GateId, params: StrategyParams): string {
  return GATE_TEXT[gate](params);
}

export function describeBuy(input: {
  now: Date;
  candidate: ContractCandidate;
  fillPrice: number;
  reading: IndexReading;
  /** Contracts that passed the checks; the best-ranked one was bought. */
  candidateCount: number;
  params: StrategyParams;
  /** A zone reversal (zoneReversal.ts): the zone and the candle that turned at it. */
  zone?: { zone: Zone; pattern: CandlePatternName };
  /** A reversal trade (turnLevels.ts): the turn it waited for. */
  reversal?: WaitingReversal;
  /** The analyst zone ahead, where the trade is sold (analystLevelExit.ts). */
  levelTarget?: LevelTarget;
}): string {
  const { candidate, fillPrice, params } = input;
  const levelSale =
    input.levelTarget && params.analystLevelExit
      ? ` ${levelSaleText(candidate.index, candidate.side, input.levelTarget, params.analystLevelExit)}`
      : '';
  const direction = candidate.side === 'CE' ? 'rise' : 'fall';
  const chartPlan = input.reading.chart?.plans[candidate.side];
  const turnWhy = input.zone
    ? zoneTurnText(input.reading, candidate.side, input.zone)
    : input.reversal
      ? `Why: ${turnMadeText(input.reversal, params)}, so we bet on that turn. `
      : null;
  const opening =
    `Bought 1 lot (${candidate.lotSize} units) of ${describeContract(candidate)} at ${formatInr(fillPrice)} ` +
    `at ${formatIstTime(input.now)}, betting that ${candidate.index} will ${direction}. `;
  const pick =
    input.candidateCount === 1
      ? 'It was the only option that passed our checks for price, trading costs and ease of trading.'
      : params.botTargetPremium !== null
        ? `It was the option priced nearest ${formatInr(params.botTargetPremium)} of the ${input.candidateCount} that passed our checks.`
        : `It was the best-ranked of ${input.candidateCount} options that passed our checks.`;
  if (candidate.plan && chartPlan) {
    return finish(
      opening +
        (turnWhy ??
          `Why: ${joinReasons(supportingReasons(input.reading, candidate.side, 3))}. ` +
            chartText(input.reading, candidate.side, params)) +
        `${pick} ` +
        planText({
          candidate,
          plan: candidate.plan,
          targetKind: chartPlan.targetKind,
          rewardToRisk: chartPlan.rewardToRisk,
          params,
          ...(chartPlan.stopBeyondBrokenLevel && input.reading.trendDayEntry?.trigger
            ? { brokenLevelName: input.reading.trendDayEntry.trigger.name }
            : {}),
        }),
      levelSale,
    );
  }
  const stopPrice = fillPrice * (1 - params.stopLossPct / 100);
  const protectFrom = fillPrice * (1 + params.breakevenActivatePct / 100);
  const lockAt = fillPrice * (1 + params.breakevenLockPct / 100);
  const indexStop = indexStopText(candidate.index, candidate.side, input.reading.spot, params);
  return finish(
    opening +
      (turnWhy ??
        `Why: ${joinReasons(supportingReasons(input.reading, candidate.side))}. ` +
          roomText(input.reading, candidate.side, params)) +
      `${pick} ` +
      `Plan: sell if the price falls to ${formatInr(stopPrice)} (−${params.stopLossPct}%)${indexStop}, ` +
      `protect profits once it reaches ${formatInr(protectFrom)} (+${params.breakevenActivatePct}%) ` +
      `by moving the exit up to ${formatInr(lockAt)}, keep a growing share of bigger gains, ` +
      `and sell by ${formatClockTime(params.squareOffMinute)} at the latest.`,
    levelSale,
  );
}

/** "26,000–26,150", or "25,900" for a single level. */
function rangeText(low: number, high: number): string {
  return low === high
    ? wholeNumber.format(low)
    : `${wholeNumber.format(low)}–${wholeNumber.format(high)}`;
}

/** "Also sold, whatever the option price, if NIFTY rises to 25,961, near the analyst resistance 26,000–26,150." */
function levelSaleText(
  index: string,
  side: OptionSide,
  target: LevelTarget,
  rule: { nearPct: number },
): string {
  const sellAt = wholeNumber.format(levelSellSpot(target, side, rule));
  return (
    `Also sold, whatever the option price, if ${index} ${side === 'CE' ? 'rises' : 'falls'} to ${sellAt}, ` +
    `near the analyst ${target.kind} ${rangeText(target.low, target.high)}.`
  );
}

/** "resistance 26,000–26,150 (last week's analyst lists)" or "support 25,900 (…)". */
function zoneText(zone: Zone): string {
  const range = rangeText(zone.low, zone.high);
  const from =
    zone.from === 'analyst'
      ? "last week's analyst lists"
      : `the ${zone.kind === 'resistance' ? 'call' : 'put'} strike with the most new positions today`;
  return `${zone.kind} ${range} (${from})`;
}

/** The "Why:" of a zone reversal BUY. */
function zoneTurnText(
  reading: IndexReading,
  side: OptionSide,
  input: { zone: Zone; pattern: CandlePatternName },
): string {
  const at = reading.spot === null ? '' : ` (${wholeNumber.format(reading.spot)})`;
  const pattern = PATTERN_TEXT[input.pattern] ?? input.pattern.replaceAll('_', ' ');
  return (
    `Why: the 15-minute trend is flat, so the market is moving sideways, and ${reading.index}${at} ` +
    `is at ${zoneText(input.zone)}; the last 5-minute candles show ${pattern}, so we bet on a ` +
    `${side === 'CE' ? 'bounce up' : 'turn down'} from that zone. `
  );
}

/**
 * What the zone check saw when the bot skipped on a flat 15-minute trend, added to the SKIP
 * text; null when it did not look (the trend was not flat, or the bot had other reasons).
 */
export function describeZoneSkip(decision: ZoneDecision, index: string): string | null {
  if (decision.action === 'BUY') {
    return null;
  }
  switch (decision.reason) {
    case 'not-at-zone':
      return `Zone check: ${index} is not near a support or resistance zone.`;
    case 'at-both':
      return `Zone check: ${index} is at ${decision.zones.map(zoneText).join(' and ')} at once, so there is no side to take.`;
    case 'no-turn-candle': {
      const zone = decision.zones[0];
      const turn = zone?.kind === 'resistance' ? 'down' : 'up';
      return zone
        ? `Zone check: ${index} is at ${zoneText(zone)}, but the last 5-minute candle has not turned ${turn} from it.`
        : null;
    }
    default:
      return null;
  }
}

/** "3 levels where it already turned down this month (25,429, 25,471 and 25,472)". */
function turnLevelsText(turn: WaitingReversal): string {
  const prices = [...turn.turns].sort((a, b) => a - b).map((price) => wholeNumber.format(price));
  return (
    `${prices.length} levels where it already turned ${turn.side === 'PE' ? 'down' : 'up'} this month ` +
    `(${prices.slice(0, -1).join(', ')} and ${prices.at(-1)})`
  );
}

/**
 * "NIFTY stood at 25,452 at 10:00 AM, near 3 levels where it already turned down this month (…),
 * and has fallen at least 50 points since". `then`: what the rider did there, put before the "and".
 */
function turnMadeText(turn: WaitingReversal, params: StrategyParams, then = ''): string {
  return (
    `NIFTY stood at ${wholeNumber.format(turn.from)} at ${formatClockTime(turn.minute)}, ` +
    `near ${turnLevelsText(turn)}${then}, and has ${turn.side === 'PE' ? 'fallen' : 'risen'} ` +
    `at least ${params.turnLevels.reversalPoints} points since`
  );
}

/** For the SKIP text: why the rider did not buy where NIFTY had turned before, and what it waits for. */
export function describeTurnLevelSkip(turn: WaitingReversal, params: StrategyParams): string {
  const { nearPoints, reversalPoints, reversalMinutes } = params.turnLevels;
  const [heldBack, move, other] =
    turn.side === 'PE' ? ['call', 'falls', 'put'] : ['put', 'rises', 'call'];
  return (
    `The rider did not buy a ${heldBack}: NIFTY (${wholeNumber.format(turn.from)}) is within ` +
    `${nearPoints} points of ${turnLevelsText(turn)}. If it ${move} ${reversalPoints} points by ` +
    `${formatClockTime(turn.minute + reversalMinutes)}, the rider buys a ${other} instead.`
  );
}

/**
 * When the average-price exit of a rider trade is checked, in words: "on the hour and half-hour
 * (also at 10:15 AM, 10:20 AM and 10:25 AM)".
 */
function riderMarksText(boughtAt: Date, params: StrategyParams): string {
  const marks = [...params.rider.exitCheckMinutes].sort((left, right) => left - right);
  const usual =
    marks.length === 2 && marks[0] === 0 && marks[1] === 30
      ? 'on the hour and half-hour'
      : `at ${marks.map((minute) => `:${String(minute).padStart(2, '0')}`).join(' and ')} past each hour`;
  const extra = riderExtraChecks(boughtAt, params).map((minute) => formatClockTime(minute));
  if (extra.length === 0) {
    return usual;
  }
  const last = extra[extra.length - 1];
  const list = extra.length === 1 ? last : `${extra.slice(0, -1).join(', ')} and ${last}`;
  return `${usual} (also at ${list})`;
}

/** "60% of its best gain": the share the rider's profit lock keeps. */
function riderKeepText(params: StrategyParams): string {
  return `${Math.round(params.rider.lockKeepFraction * 100)}% of its best gain`;
}

/** The rider's profit lock as planned at BUY. */
function riderLockPlanText(params: StrategyParams): string {
  return params.rider.lockFromInr > 0
    ? `Once it is ₹${params.rider.lockFromInr} above the buy price, the stop-loss order moves up to keep ` +
        `${riderKeepText(params)}, rising as the gain grows; there is no target sell, so a strong move is ridden.`
    : 'No profit lock: the trade is meant to ride the whole move.';
}

/** "1 lot" or "2 lots": the lots a trade was bought with. */
function lotsText(position: Pick<OpenPosition, 'lots'>): string {
  const lots = position.lots ?? 1;
  return `${lots} lot${lots === 1 ? '' : 's'}`;
}

/** "the stop-loss moves up to ₹20 under the option's price": what happens at the option wall. */
function riderWallStopText(rule: NonNullable<StrategyParams['rider']['wallExit']>): string {
  return `the stop-loss moves up to ₹${rule.stopGapInr} under the option's price`;
}

/**
 * What the option wall does to a rider trade; null when it has none. Before the wall: "if NIFTY
 * falls to 25,839, near the option wall at 25,800 (the put strike with the most open interest), the
 * stop-loss moves up to ₹20 under the option's price". `atWall`: the index is there at this review.
 * `lastWall` is the wall at the review before, named when it has moved since.
 */
function riderWallText(input: {
  index: string;
  side: OptionSide;
  wall: number | null | undefined;
  params: StrategyParams;
  lastWall?: number | null | undefined;
  atWall?: boolean | undefined;
}): string | null {
  const { index, side, wall } = input;
  const rule = input.params.rider.wallExit;
  if (rule === null || wall === null || wall === undefined) {
    return null;
  }
  const lastWall = input.lastWall ?? wall;
  const moved =
    lastWall === wall ? '' : `; it was at ${wholeNumber.format(lastWall)} at the last check`;
  const wallAt =
    `the option wall at ${wholeNumber.format(wall)} ` +
    `(the ${side === 'CE' ? 'call' : 'put'} strike with the most open interest${moved})`;
  if (input.atWall) {
    return (
      `${index} has reached ${wallAt}: if the wall breaks, the trade goes on, and if it holds, ` +
      'the stop-loss sells it'
    );
  }
  const near = wholeNumber.format(levelSellSpot({ price: wall }, side, rule));
  return (
    `if ${index} ${side === 'CE' ? 'rises' : 'falls'} to ${near}, near ${wallAt}, ` +
    riderWallStopText(rule)
  );
}

/** The rider's minimum hold as planned at BUY: "For the first 15 minutes … "; empty when off. */
function riderHoldPlanText(boughtAt: Date, params: StrategyParams): string {
  const endsAt = riderHoldEndsAt(boughtAt, params);
  if (endsAt === null) {
    return '';
  }
  return `For the first ${params.rider.minHoldMinutes} minutes (until ${formatIstTime(endsAt)}) only that stop-loss can sell it. `;
}

/** "72% of NIFTY's biggest stocks (by weight) had risen since 9:30 AM", rounded down. */
function bigStocksText(side: OptionSide, sharePct: number, sinceMinute: number): string {
  return (
    `${Math.floor(sharePct)}% of NIFTY's biggest stocks (by weight) had ` +
    `${side === 'CE' ? 'risen' : 'fallen'} since ${formatClockTime(sinceMinute)}`
  );
}

/** Why the rider did not buy when the biggest NIFTY stocks stopped it, for the SKIP text. */
export function describeBigStocksSkip(
  side: OptionSide,
  sharePct: number,
  params: StrategyParams,
): string | null {
  const rule = params.rider.bigStocks;
  return rule === null
    ? null
    : `The rider did not buy a ${side === 'CE' ? 'call' : 'put'}: only ` +
        `${bigStocksText(side, sharePct, rule.sinceMinute)}, and it needs at least ${rule.minSharePct}%.`;
}

/** VWAP rider BUY (vwapRider.ts): no votes or chart plan, and a late profit lock. */
export function describeRiderBuy(input: {
  now: Date;
  candidate: ContractCandidate;
  fillPrice: number;
  premiumStop: number;
  params: StrategyParams;
  /** Strong day (`isRiderStrongDay`): no VWAP exit, `lots` lots. */
  strongDay?: boolean;
  /** Why it is a strong day; without it a strong day is put down to VIX. */
  strongDayReasons?: readonly RiderStrongDayReason[];
  /** India VIX change since yesterday's close, for the strong-day line. */
  vixPct?: number | null;
  /** NIFTY's open against yesterday's close, %, for the strong-day line. */
  gapPct?: number | null;
  /** Lots bought (1 unless a strong day buys more). */
  lots?: number;
  /** The option wall ahead at the buy, where the stop-loss moves up; null when there is none. */
  wallTarget?: number | null;
  /** % of NIFTY's biggest stocks that had moved the trade's way; null when not checked. */
  bigStocksPct?: number | null;
  /** When the rider's first trade, still open, was bought; only for its second trade. */
  firstTradeAt?: Date;
  /** A reversal trade (turnLevels.ts): the turn it waited for after a trade was held back. */
  reversal?: WaitingReversal;
}): string {
  const { candidate, fillPrice, params } = input;
  const above = candidate.side === 'CE';
  const strong = input.strongDay === true;
  const lots = input.lots ?? 1;
  const reasons = input.strongDayReasons?.length ? input.strongDayReasons : ['vix-up'];
  const why: string[] = [];
  if (reasons.includes('vix-up')) {
    const vixRise =
      input.vixPct === null || input.vixPct === undefined
        ? `${params.rider.strongDayVixRisePct}% or more`
        : `${input.vixPct.toFixed(1)}%`;
    why.push(`the fear index (India VIX) is up ${vixRise} since yesterday`);
  }
  if (reasons.includes('big-gap')) {
    const gap = input.gapPct ?? null;
    why.push(
      gap === null
        ? `NIFTY opened ${params.rider.strongDayGapPct}% or more away from yesterday's close`
        : `NIFTY opened ${Math.abs(gap).toFixed(1)}% ${gap > 0 ? 'above' : 'below'} yesterday's close`,
    );
  }
  const strongText = strong
    ? `Strong day: ${why.join(' and ')}, and the market signals do not point against the trade, so it ` +
      `${lots > 1 ? `is bought with ${lots} lots and ` : ''}is not sold on the day's average price checks. `
    : '';
  const { wallExit } = params.rider;
  const wallText = riderWallText({
    index: candidate.index,
    side: candidate.side,
    wall: input.wallTarget,
    params,
  });
  const wallPlan =
    wallExit === null
      ? ''
      : wallText === null
        ? ` No option wall lies ahead now; it is checked again every 5 minutes, and ${riderWallStopText(wallExit)} if ${candidate.index} comes near one.`
        : ` Also, ${wallText}, so the trade goes on if the wall breaks. The wall is checked again every 5 minutes, and this level moves with it.`;
  const { bigStocksPct = null } = input;
  const stocksText =
    params.rider.bigStocks === null || bigStocksPct === null
      ? ''
      : `${bigStocksText(candidate.side, bigStocksPct, params.rider.bigStocks.sinceMinute)}. `;
  const vwapPlan = strong
    ? ''
    : `or if futures close ${above ? 'below' : 'above'} the day's average price ${riderMarksText(input.now, params)}, `;
  const besideText = input.firstTradeAt
    ? `, beside the open ${formatIstTime(input.firstTradeAt)} trade,`
    : '';
  const whyText = input.reversal
    ? `to ride a turn: ${turnMadeText(input.reversal, params, `, so no ${above ? 'put' : 'call'} was bought`)}. `
    : `to ride the day's move: ${candidate.index} futures were ` +
      `${above ? 'above' : 'below'} the day's average traded price, so the move so far is ${above ? 'up' : 'down'}. `;
  return finish(
    `Bought ${lots} lot${lots === 1 ? '' : 's'} (${candidate.lotSize * lots} units) of ${describeContract(candidate)} at ${formatInr(fillPrice)} ` +
      `at ${formatIstTime(input.now)}${besideText} ${whyText}` +
      stocksText +
      `It was the option priced nearest ${formatInr(params.rider.targetPremium)} that passed our checks. ` +
      strongText +
      `Plan: sell if the price falls to ${formatInr(input.premiumStop)} (−${params.rider.stopLossPct}%), ` +
      vwapPlan +
      `and sell by ${formatClockTime(params.rider.squareOffMinute)} at the latest. ` +
      riderHoldPlanText(input.now, params) +
      riderLockPlanText(params),
    wallPlan,
  );
}

/** VWAP rider HOLD: where the stop (or its profit lock) and the average-price exit stand. */
export function describeRiderHold(input: {
  position: OpenPosition;
  price: number | null;
  netPnlInr: number | null;
  reading: Pick<IndexReading, 'futuresPrice' | 'vwap'> | null;
  params: StrategyParams;
  /** The review time: inside the minimum hold only the planned stop is described as live. */
  now?: Date;
  /** The option wall at the review before, named in the text when it has moved. */
  lastWall?: number | null;
  /** True when the index is at the option wall, or past it, at this review. */
  atWall?: boolean;
}): string {
  const { position, params } = input;
  const contract = describeContract(position);
  const stopPrice = stopTriggerPrice(position, params);
  const holdEndsAt = riderHoldEndsAt(position.enteredAt, params);
  const inHold = input.now !== undefined && inRiderMinHold(position, input.now, params);
  const above = position.side === 'CE';
  const strong = position.riderStrongDay === true;
  const locked = riderLockPrice(position, params) !== null;
  const lockText = locked
    ? `the profit lock, keeping ${riderKeepText(params)} of ${formatInr(position.peakPrice - position.entryPrice)}`
    : params.rider.lockFromInr > 0
      ? `it moves up to keep ${riderKeepText(params)} once the option reaches ${formatInr(position.entryPrice + params.rider.lockFromInr)}`
      : '';
  // The stop from the option wall is named while it is the highest; the profit lock may come later.
  const stopText =
    stopReason(position, params) === 'option-wall'
      ? `moved up at the option wall${locked || lockText === '' ? '' : `; ${lockText}`}`
      : lockText;
  const wallText = riderWallText({
    index: position.index,
    side: position.side,
    wall: position.wallTarget,
    params,
    lastWall: input.lastWall,
    atWall: input.atWall,
  });
  const holdText =
    inHold && holdEndsAt !== null
      ? `until ${formatIstTime(holdEndsAt)} only the stop-loss order at ` +
        `${formatInr(stopTriggerPrice(position, params, input.now))} can sell it; after that `
      : '';
  const squareOff = formatClockTime(params.rider.squareOffMinute);
  const vwapText = strong
    ? `on this strong day it is not sold on the day's average price checks, and it sells by ${squareOff} at the latest`
    : `it also sells if futures close ${above ? 'below' : 'above'} the day's average price ` +
      `${riderMarksText(position.enteredAt, params)}, and by ${squareOff} at the latest`;
  const exits =
    `${holdText}the stop-loss order sells at ${formatInr(stopPrice)}` +
    `${stopText === '' ? '' : ` (${stopText})`}; ${vwapText}${wallText === null ? '' : `; ${wallText}`}`;
  const pnlPct = pctChange(position.entryPrice, input.price);
  if (input.price === null || pnlPct === null) {
    return finish(
      `Holding ${contract}, bought at ${formatInr(position.entryPrice)} to ride the day's move. ` +
        `The latest price was not available; ${exits}.`,
    );
  }
  const money =
    input.netPnlInr === null
      ? ''
      : `, about ${formatSignedInr(input.netPnlInr)} on ${lotsText(position)} after estimated charges`;
  const { futuresPrice, vwap } = input.reading ?? { futuresPrice: null, vwap: null };
  const onSide =
    futuresPrice === null || vwap === null
      ? ''
      : (above ? futuresPrice > vwap : futuresPrice < vwap)
        ? ` Futures are still ${above ? 'above' : 'below'} the day's average price, so the move is on.`
        : strong
          ? ` Futures are ${above ? 'below' : 'above'} the day's average price for now, which does not sell it on a strong day.`
          : ` Futures are ${above ? 'below' : 'above'} the day's average price for now; the next check decides.`;
  return finish(
    `Holding ${contract} to ride the day's move. Bought at ${formatInr(position.entryPrice)}, ` +
      `now ${formatInr(input.price)} (${formatPct(pnlPct)}${money}).${onSide} Exits: ${exits}.`,
  );
}

export function describeSkip(input: {
  now: Date;
  blockedBy: readonly GateId[];
  leaning: Leaning | null;
  reading: IndexReading | null;
  params: StrategyParams;
  detail?: string;
}): string {
  const reasons = input.blockedBy.slice(0, 3).map((gate) => describeGate(gate, input.params));
  const byTrend = input.params.entryMode === 'pullback' && Boolean(input.reading?.chart);
  const situation = input.leaning
    ? byTrend
      ? `The 15-minute trend for ${input.leaning.index} points ${input.leaning.side === 'CE' ? 'up' : 'down'}, ` +
        `but we held back because ${joinReasons(reasons)}.`
      : `${input.leaning.index} is leaning ${input.leaning.side === 'CE' ? 'upward' : 'downward'} ` +
        `(${Math.abs(input.leaning.score)} of 8 signals agree), but we held back because ${joinReasons(reasons)}.`
    : `The market shows no clear direction, and we held back because ${joinReasons(reasons)}.`;
  const seen =
    input.leaning && input.reading
      ? supportingReasons(input.reading, input.leaning.side, 2)
      : input.reading
        ? input.reading.signals.slice(0, 2).map((signal) => signal.plain)
        : [];
  return finish(
    `No trade at ${formatIstTime(input.now)}. ${situation}` +
      (seen.length > 0 ? ` What we see: ${joinReasons(seen)}.` : '') +
      (input.detail ? ` ${input.detail}` : ''),
  );
}

export function describeHold(input: {
  position: OpenPosition;
  price: number | null;
  netPnlInr: number | null;
  reading: IndexReading | null;
  params: StrategyParams;
}): string {
  const { position, params } = input;
  const contract = describeContract(position);
  // The stop-loss order moves up with the profit lock.
  const stopPrice = stopTriggerPrice(position, params);
  const pnlPct = pctChange(position.entryPrice, input.price);
  if (input.price === null || pnlPct === null) {
    return finish(
      `Holding ${contract}, bought at ${formatInr(position.entryPrice)}. The latest price was not ` +
        `available; the stop-loss order at ${formatInr(stopPrice)} and the ${formatClockTime(params.squareOffMinute)} sell-off still apply.`,
    );
  }
  const money =
    input.netPnlInr === null
      ? ''
      : `, about ${formatSignedInr(input.netPnlInr)} on 1 lot after estimated charges`;
  const peakGainPct =
    pctChange(position.entryPrice, Math.max(position.peakPrice, input.price)) ?? 0;
  const floor = profitFloor(peakGainPct, params, false, position.entryPrice);
  const floorPrice = floor ? position.entryPrice * (1 + floor.floorPct / 100) : null;
  const lockPrice = position.entryPrice + params.profitLockInr;
  const breakevenFrom = position.entryPrice * (1 + params.breakevenActivatePct / 100);
  // With the ratchet: where the stop-loss order sits now, and where it moves to once armed.
  const lockLevel = profitLockLevelInr(
    position.entryPrice,
    Math.max(position.peakPrice, input.price),
    params,
  );
  const lockStarts =
    params.profitStepInr > 0
      ? `the stop-loss order moves up to ${lockedAtText(position.entryPrice, params.profitLockStartInr)} ` +
        `once the option reaches ${formatInr(lockPrice)}`
      : null;
  const protection =
    floor === null || floorPrice === null
      ? lockPrice <= breakevenFrom
        ? (lockStarts ??
          `the ₹${params.profitLockInr} profit lock starts at ${formatInr(lockPrice)}`)
        : `profit protection starts at ${formatInr(breakevenFrom)} and ` +
          (lockStarts ?? `the ₹${params.profitLockInr} profit lock at ${formatInr(lockPrice)}`)
      : floor.kind === 'lock'
        ? params.profitStepInr > 0
          ? `the stop-loss order has moved up to ${lockedAtText(position.entryPrice, lockLevel ?? params.profitLockStartInr)} ` +
            `and rises ₹${params.profitStepInr} with every further ₹${params.profitStepInr} gain`
          : `the ₹${params.profitLockInr} profit lock is on, so it sells below ${formatInr(floorPrice)}`
        : floor.kind === 'breakeven'
          ? `the exit has moved up to ${formatInr(floorPrice)} so this trade cannot turn into a loss`
          : `profit protection is on and sells below ${formatInr(floorPrice)}`;
  const exits =
    position.stopSpot !== null
      ? `Exit if ${position.index} ${position.side === 'CE' ? 'falls below' : 'rises above'} ` +
        `${wholeNumber.format(position.stopSpot)}; the stop-loss order sells if the option trades at ${formatInr(stopPrice)}`
      : `Safety exit at ${formatInr(stopPrice)}` +
        indexStopText(position.index, position.side, position.entrySpot, params);
  const support = input.reading ? supportingReasons(input.reading, position.side, 1) : [];
  const trend =
    support.length > 0
      ? ` The move is still on track: ${support[0]}.`
      : input.reading
        ? ' Signals are mixed, so the safety rules stay in charge.'
        : '';
  const takeProfit =
    params.takeProfitInr > 0
      ? `takes profit at ${formatInr(position.entryPrice + params.takeProfitInr)}; `
      : '';
  return finish(
    `Holding ${contract}. Bought at ${formatInr(position.entryPrice)}, now ${formatInr(input.price)} ` +
      `(${formatPct(pnlPct)}${money}).${trend} ${exits}; ${protection}; ${takeProfit}` +
      `sells by ${formatClockTime(params.squareOffMinute)} at the latest.`,
  );
}

const UNRESTORABLE_TEXT =
  'this open trade could not be rebuilt on start-up, so it was marked sold to keep one trade at a time';

const EXIT_TEXT: Record<ExitReason, (params: StrategyParams, position: OpenPosition) => string> = {
  'square-off': (p, position) =>
    `it is ${formatClockTime(isRiderTrade(position) ? p.rider.squareOffMinute : p.squareOffMinute)}, ` +
    'when every position is closed so nothing is carried overnight',
  'stale-position': () =>
    'this position was left open from an earlier day, so it was closed at the first chance',
  'stop-loss': (p, position) =>
    position.premiumStop !== null
      ? `the option traded at our planned loss limit of ${formatInr(position.premiumStop)}, so the stop-loss order sold it at the next price`
      : `the option traded at our safety limit (−${p.stopLossPct}% from the buy price), so the stop-loss order sold it at the next price`,
  'trailing-stop': (_, position) =>
    `the price fell back from its best level of ${formatInr(position.peakPrice)}, so we locked in part of the gain`,
  'time-stop': (p) =>
    `the option had not gained after ${p.timeStopMinutes} minutes, and options lose value as time passes`,
  'trend-reversal': (p) =>
    p.entryMode === 'pullback'
      ? 'the 15-minute trend turned against the trade'
      : 'the market turned against the trade',
  'news-risk': () => 'major market-moving news came out while the trade was losing',
  unrestorable: () => UNRESTORABLE_TEXT,
  'index-stop': (p) =>
    `the index moved ${p.indexStopPct}% against the trade since we bought, so the reason for the trade no longer held`,
  'breakeven-stop': (p) =>
    `the option had gained ${p.breakevenActivatePct}% and then fell back to our break-even exit, so a winning trade was not allowed to turn into a loss`,
  'level-reached': (_, position) =>
    `the index reached a level many option sellers are betting it will not cross, and the price slipped from its best of ${formatInr(position.peakPrice)}, so we locked in most of the gain`,
  'chart-stop': (_, position) =>
    position.stopSpot === null
      ? 'the index broke the chart level that supported the trade'
      : `${position.index} ${position.side === 'CE' ? 'fell below' : 'rose above'} ${wholeNumber.format(position.stopSpot)}, ` +
        `past the ${position.side === 'CE' ? 'low' : 'high'} that supported the trade, so the chart no longer backed it`,
  'profit-lock': (p, position) => {
    if (isRiderTrade(position)) {
      return (
        `the option had gained ${formatInr(position.peakPrice - position.entryPrice)} and slipped back to its profit lock at ` +
        `${formatInr(riderLockPrice(position, p) ?? position.entryPrice)}, which keeps ${riderKeepText(p)}`
      );
    }
    const level = profitLockLevelInr(position.entryPrice, position.peakPrice, p) ?? p.profitLockInr;
    const best = Math.max(level, position.peakPrice - position.entryPrice);
    if (level === 0) {
      return (
        `the option had gained ${formatInr(best)} and slipped back to the buy price, ${formatInr(position.entryPrice)}, ` +
        `where its stop-loss order moved once it was ₹${p.profitLockInr} up, so the trade did not turn into a loss before charges`
      );
    }
    return (
      `the option had gained ${formatInr(best)} and slipped back to its profit lock at ` +
      `${formatInr(position.entryPrice + level)} (₹${level} above the buy price), so the gain was kept`
    );
  },
  'target-reached': (p, position) =>
    `the option reached our ₹${p.takeProfitInr} profit target at ${formatInr(position.entryPrice + p.takeProfitInr)}`,
  'analyst-level': (_, position) => {
    const target = position.levelTarget;
    return target
      ? `${position.index} reached the analyst ${target.kind} ${rangeText(target.low, target.high)} that lay ` +
          `ahead when we bought, where ${position.side === 'CE' ? 'rises' : 'falls'} often stall, so the ` +
          'trade was sold there as planned'
      : `${position.index} reached the analyst level that lay ahead when we bought, so the trade was sold there as planned`;
  },
  'option-wall': (_, position) =>
    `${position.index} had reached the option wall (the ${position.side === 'CE' ? 'call' : 'put'} strike with ` +
    `the most open interest), where ${position.side === 'CE' ? 'rises' : 'falls'} often stall, so the stop-loss had ` +
    `moved up${position.wallStop === undefined ? '' : ` to ${formatInr(position.wallStop)}`}; the option then slipped back to it`,
  'vwap-cross': (p, position) =>
    `futures closed ${position.side === 'CE' ? 'below' : 'above'} the day's average traded price ` +
    `at one of the checks ${riderMarksText(position.enteredAt, p)}, so the day's move this trade was riding had turned`,
};

/** Planned loss on the units bought at the premium stop, charges included; null without a planned stop. */
function plannedLossInr(position: OpenPosition): number | null {
  if (position.premiumStop === null || position.lotSize === null) {
    return null;
  }
  const costs = estimateOptionsRoundTripCost({
    buyPremium: position.entryPrice,
    sellPremium: position.premiumStop,
    quantity: position.lotSize,
  });
  return (position.entryPrice - position.premiumStop) * position.lotSize + costs.totalInr;
}

/** SELL for an open trade that start-up could not rebuild into a position. */
export function describeUnrestorableExit(input: {
  symbol: string;
  exitPrice: number | null;
  buyPrice: number | null;
}): string {
  const result =
    input.exitPrice === null ? 'at the last known price' : `at ${formatInr(input.exitPrice)}`;
  const bought = input.buyPrice === null ? '' : ` It was bought at ${formatInr(input.buyPrice)}.`;
  return finish(
    `Sold ${input.symbol} ${result}. Reason: ${UNRESTORABLE_TEXT}.${bought}`,
  );
}

export function describeExit(input: {
  now: Date;
  position: OpenPosition;
  exitPrice: number | null;
  reason: ExitReason;
  netPnlInr: number | null;
  params: StrategyParams;
  /** The exit price is that day's 3:15 PM price, not today's (a position left open overnight). */
  pricedAtSquareOff?: boolean;
}): string {
  const { position } = input;
  const pnlPct = pctChange(position.entryPrice, input.exitPrice);
  const result =
    input.exitPrice === null || pnlPct === null
      ? 'at the last known price'
      : `at ${formatInr(input.exitPrice)} (${formatPct(pnlPct)}` +
        (input.netPnlInr === null
          ? ')'
          : `, about ${formatSignedInr(input.netPnlInr)} after estimated charges on ${lotsText(position)})`);
  const reason = EXIT_TEXT[input.reason](input.params, position);
  const pricing = input.pricedAtSquareOff
    ? ` It is recorded at its ${formatClockTime(input.params.squareOffMinute)} price on the day it was bought, when it should have been sold.`
    : '';
  const planned = plannedLossInr(position);
  const plan =
    planned !== null && input.netPnlInr !== null && input.netPnlInr < 0
      ? ` The planned loss limit was about ${formatInr(planned)}.`
      : '';
  return finish(
    `Sold ${describeContract(position)} ${result}. Reason: ${reason}. ` +
      `It was bought at ${formatInr(position.entryPrice)} at ${formatIstTime(position.enteredAt)} ` +
      `and held for ${minutesBetween(position.enteredAt, input.now)} minutes.${pricing}${plan}`,
  );
}
