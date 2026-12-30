import { createHash } from 'node:crypto';

/** Thresholds behind the eight market votes (see signals.ts). */
export type SignalThresholds = {
  vwapBandPct: number;
  positioningBars: number;
  futuresOiChangePct: number;
  futuresPriceChangePct: number;
  optionFlowStrikes: number;
  optionFlowPct: number;
  volumeSurgeMultiple: number;
  volumeValidFromMinute: number;
  breadthUpPct: number;
  breadthDownPct: number;
  vixMovePct: number;
  usdInrMovePct: number;
  crudeMovePct: number;
  gapPct: number;
  headlineTone: number;
};

/**
 * Chart reading on completed 5-minute futures bars (chart.ts). "ATR" is the 14-bar average true
 * range: the size of a normal 5-minute swing, which scales every distance below.
 */
export type ChartParams = {
  /** Gain to the next level must be at least this many times the loss at the stop (Varsity: 1.5). */
  minRewardToRisk: number;
  atrPeriod: number;
  /** A swing high (low) is above (below) this many bars on each side. */
  swingBars: number;
  /** The stop sits this many ATRs beyond the low (calls) or high (puts) of the last two candles. */
  stopBufferAtr: number;
  /** Stops closer than this many ATRs to the price get hit by normal 5-minute noise. */
  minStopAtr: number;
  /** A level this close (in ATRs) ahead of the price counts as being at it. */
  levelBufferAtr: number;
  /** A net move of `maxBurstAtr` ATRs or more over the last `burstBars` bars is a climax. */
  burstBars: number;
  maxBurstAtr: number;
  /** A confirming candle closes in this top (calls) or bottom (puts) share of its range... */
  confirmCloseLocation: number;
  /** ...is at least this many ATRs tall... */
  minSignalRangeAtr: number;
  /** ...and trades at least this multiple of the usual volume for its time of day. */
  minSignalVolumeRatio: number;
  /** Bigger-picture trend: an EMA of `trendEmaPeriod` bars of `trendMinutes` minutes. */
  trendMinutes: number;
  trendEmaPeriod: number;
  /** Target when no level lies ahead of the price, in ATRs. */
  targetFallbackAtr: number;
  /** The index move the ₹ target needs must be within this many ATRs (else a dead market). */
  maxTargetAtr: number;
  /** Pullback entries: the price must be back within this many ATRs of VWAP or the 21-bar EMA. */
  maxValueGapAtr: number;
  /** When the votes agree with the trend by at least this score, a shallower pullback will do... */
  strongTrendScore: number;
  /** ...up to this many ATRs from value (strong trend days never come all the way back). */
  strongTrendMaxValueGapAtr: number;
};

/**
 * Trend days (trendDay.ts): a day the index runs one way. Trades in its direction may also enter
 * on a breakout, without waiting for a pullback to value.
 */
export type TrendDayParams = {
  /** The day is checked from this minute until `checkUntilMinute`; once flagged it stays flagged. */
  checkFromMinute: number;
  checkUntilMinute: number;
  /** At least this many of the 5 checks must agree on a side, and more than on the other side. */
  checksNeeded: number;
  /** Breadth check: at least this % of the breadth stocks up (calls), at most `breadthDownPct` (puts). */
  breadthUpPct: number;
  breadthDownPct: number;
  /** VWAP check: the price is above a VWAP that rose for this many 5-minute candles in a row. */
  vwapRisingBars: number;
  /** Trend-strength check: ADX(14) of the completed 15-minute candles is at least this. */
  trendStrengthMin: number;
  /** Range check: the first hour's range is at least this share of the average daily range. */
  firstHourRangeOfDayRange: number;
  /** Breakout entries start at this minute... */
  breakoutFromMinute: number;
  /** ...and need a candle with at least this multiple of the day's median 5-minute volume. */
  breakoutVolumeMultiple: number;
};

/** Levels where NIFTY already turned this month, and the turn there again (turnLevels.ts). */
export type TurnLevelParams = {
  /** A high counts when NIFTY rose at least this % to it... */
  approachPct: number;
  /** ...and then fell at least this % before it was above it again; a low the other way round. */
  awayPct: number;
  /** NIFTY stands at such levels when at least `minTurns` of them are within this many points. */
  nearPoints: number;
  minTurns: number;
  /** A reversal trade is bought once NIFTY has moved this many points away from there... */
  reversalPoints: number;
  /** ...within this many minutes. */
  reversalMinutes: number;
};

/**
 * VWAP rider (vwapRider.ts): a second setup beside the bot, also while a bot trade is open. At
 * `checkMinute` it buys the side of VWAP the future is on and holds it with wide exits, so a
 * rally the bot's ₹ profit lock sells early is still ridden. 45-session replay (2026-11-30, real
 * Zerodha prices): bot +₹34,958 alone, +₹57,197 with the rider; 27 rider trades won 52%.
 */
export type RiderParams = {
  /** Off by default; paper trading turns it on first. */
  enabled: boolean;
  /** The one minute (IST) the rider may buy its first trade; see `secondTrade` for the other. */
  checkMinute: number;
  /** The strike whose ask is nearest this (₹) is bought. */
  targetPremium: number;
  /**
   * Stop on the option price, % below the buy price, from the moment of the buy; only the profit
   * lock and the option wall below raise it.
   */
  stopLossPct: number;
  /**
   * ₹ per unit: once the option has been this far above the buy price, the stop-loss order rises
   * to keep `lockKeepFraction` of the best gain. 0 turns the lock off.
   */
  lockFromInr: number;
  /** Share of the best gain the rider's profit lock keeps (0.6 keeps 60%). */
  lockKeepFraction: number;
  /**
   * The option wall (the strike with the most open interest: calls above for a call, puts below
   * for a put). It is noted at the buy and read again at every 5-minute review, as it moves during
   * the day. At each review with the index within `nearPct` of the wall, or past it, the stop-loss
   * moves up to `stopGapInr` ₹ under the option's price, never down, also inside the minimum hold.
   * If the wall breaks, the trade goes on; if it holds, the stop-loss sells it. null turns it off.
   */
  wallExit: { nearPct: number; stopGapInr: number } | null;
  /**
   * Minutes after the buy when only the stop-loss (`stopLossPct`, or the one set at the option
   * wall) can sell a rider trade: the profit lock and the VWAP exit wait. 0 turns the hold off.
   */
  minHoldMinutes: number;
  /**
   * Strong day: India VIX up this % or more since yesterday's close at the rider's check, with
   * the 8 market signals not pointing against the side. A strong-day rider trade is not sold on
   * the VWAP check; the stops, the profit lock and the square-off still apply. 0 turns it off.
   */
  strongDayVixRisePct: number;
  /**
   * Strong day also when NIFTY opened at least this % away from yesterday's close (either way),
   * with the 8 market signals not pointing against the side. 0 turns this part off.
   */
  strongDayGapPct: number;
  /** Lots bought for a strong-day rider trade; 1 keeps the normal size. */
  strongDayLots: number;
  /** No rider trade when the 8 market signals point against the side the future picks. */
  skipWhenSignalsAgainst: boolean;
  /**
   * Big stocks: no rider trade when less than `minSharePct` % of the biggest NIFTY stocks, counted
   * by index weight, has moved the trade's way since `sinceMinute` (up for a call, down for a put).
   * When fewer than `minStocks` of them can be read, the rider trades without this rule. null turns
   * it off.
   */
  bigStocks: {
    sinceMinute: number;
    minSharePct: number;
    minStocks: number;
    /** NSE symbol and its weight in NIFTY 50 (%). */
    weights: Readonly<Record<string, number>>;
  } | null;
  /**
   * No rider trade where NIFTY already turned against it this month (`turnLevels`): no call at such
   * highs, no put at such lows. When NIFTY then turns there again, the rider buys that side
   * instead, with the option price of the trade held back and all its usual exits, without the
   * signal and big-stocks checks; one try. false turns both off.
   */
  blockAtTurnLevels: boolean;
  /** Minutes past the hour when the VWAP exit is checked (the half-hour marks). */
  exitCheckMinutes: readonly number[];
  /**
   * Extra VWAP exit checks this many minutes after the buy, beside `exitCheckMinutes`: 10:15, 10:20
   * and 10:25 for a 10:00 buy. A turn soon after the buy is then sold before the next half-hour
   * mark. Not on a strong day. Empty turns them off.
   */
  extraExitChecks: readonly number[];
  /** Rider trades are sold at this minute (IST) at the latest. */
  squareOffMinute: number;
  /** Rider trades a day at `checkMinute`; `secondTrade` is not counted in it. */
  maxTradesPerDay: number;
  /**
   * One more rider trade at this `checkMinute` (IST), bought only while the first one is still open
   * and only on its side (a call beside a call). It buys the option nearest its own `targetPremium`
   * (₹) and otherwise follows the same rules, with its own stop-loss, profit lock and option wall.
   * The bot's own entries wait until both are sold. null turns it off.
   */
  secondTrade: { checkMinute: number; targetPremium: number } | null;
};

/**
 * `pullback`: the 15-minute trend picks the side and a BUY waits for the price to come back to
 * value with a confirming candle; only the market-backdrop votes can block it. `momentum`: the
 * earlier rules, where the 8 votes pick the side and must agree.
 */
export type EntryMode = 'pullback' | 'momentum';

/** Every number the decision engine uses. Times are minutes after midnight IST. */
export type StrategyParams = {
  entryMode: EntryMode;
  entryStartMinute: number;
  lastEntryMinute: number;
  /**
   * A break inside the entry window: no new bot trade from `fromMinute` up to (not including)
   * `untilMinute`. Open trades are still managed. null means no break. The VWAP rider has its
   * own check time and is not affected.
   */
  entryBreak: { fromMinute: number; untilMinute: number } | null;
  /**
   * Zone reversals (zoneReversal.ts): while the 15-minute trend is flat the bot has no side, so
   * it buys a put at a resistance zone, or a call at a support zone, once the last 5-minute
   * candle turns away from it. `nearPct`: how close (% of the price) counts as at the zone.
   * null turns zone trades off.
   */
  zoneReversal: { nearPct: number } | null;
  /** Used by `rider.blockAtTurnLevels` and `botReversals`; NIFTY only. */
  turnLevels: TurnLevelParams;
  /**
   * Reversal trades of the bot: when NIFTY stood where it already turned this month (`turnLevels`)
   * and turns there again, the bot buys that side with its own rules, hours and daily limits. Its
   * own entries come first and stay as they are. Such a trade starts against the 15-minute trend,
   * so it is not sold for that. false turns it off.
   */
  botReversals: boolean;
  /**
   * Selling a bot trade at the analyst levels (analystLevelExit.ts): at the buy the bot notes the
   * nearest analyst zone ahead (above for a call, below for a put) and sells once the index is
   * within `nearPct` of it. VWAP rider trades are not affected. null turns it off.
   */
  analystLevelExit: { nearPct: number } | null;
  /** On an expiry day, no new trade after this minute; null lets expiry days trade like others. */
  expiryDayLastEntryMinute: number | null;
  /**
   * New trades use the nearest expiry at least this many trading days away: with 2, expiry day
   * and the trading day before it use the next contract.
   */
  minTradingDaysToExpiry: number;
  /**
   * Calls are bought only above the index's average close of this many days, puts only below
   * it; 0 turns the filter off.
   */
  trendAverageDays: number;
  squareOffMinute: number;
  minEntryScore: number;
  maxOpposingVotes: number;
  /** Pullback entries: the vote score must lean the trade's way by at least this (−8 turns it off). */
  minAgreeingScore: number;
  /**
   * Pullback mode: the price must be back near value (`chart.maxValueGapAtr`) before a BUY. False
   * buys in the 15-minute trend's direction wherever the price is.
   */
  requirePullback: boolean;
  /**
   * Skip a BUY that would chase a stretched move: momentum at `rsiChaseLimit` or beyond, or the
   * last few candles already `chart.maxBurstAtr` normal swings in the trade's direction. False
   * buys whatever the run-up.
   */
  blockChasing: boolean;
  rsiChaseLimit: number;
  maxVixRiseForCallsPct: number;
  newsLookbackMinutes: number;
  bigLevelBufferPct: number;
  /**
   * Without a chart reading: room to the next big option level must be at least this many times
   * `indexStopPct`. With one, `chart.minRewardToRisk` applies to the chart stop and target.
   */
  minRewardToRisk: number;
  maxTradesPerDay: number;
  maxLosingTradesPerDay: number;
  /**
   * No new trades once today's closed trades are net above this (₹), so a green day stays green;
   * null keeps trading however the day stands.
   */
  dayProfitLockInr: number | null;
  cooldownMinutes: number;
  /** Widest stop on the option price; the planned stop from the chart is never looser. */
  stopLossPct: number;
  /** Without a chart stop: sell when the index has moved this % against the trade since entry. */
  indexStopPct: number;
  /**
   * ₹ per unit. A trade needs room to gain this much over its buy price; once it has, the
   * stop-loss order moves up to buy price + `profitLockStartInr`.
   */
  profitLockInr: number;
  /**
   * ₹ per unit above the buy price where the stop-loss order moves once the option is
   * `profitLockInr` up: 0 is the buy price itself.
   */
  profitLockStartInr: number;
  /** ₹ per unit: the most a trade may lose at its chart stop, spread included (no fixed stop). */
  maxRiskPerUnitInr: number;
  /**
   * NIFTY options only: fixed stop on the option price in NIFTY points. The option is sold once it
   * has lost what NIFTY moving this far against the trade costs it, by its delta at the buy (28
   * points are about ₹18 on a weekly option near ₹300). 0 uses `stopLossInr`.
   */
  stopLossNiftyPoints: number;
  /**
   * ₹ per unit: fixed stop on the option price, buy price − this, for the other indexes and while
   * `stopLossNiftyPoints` is 0; 0 uses the chart stop.
   */
  stopLossInr: number;
  /** ₹ per unit: the stop-loss order sells with a limit this far below its trigger price. */
  stopLimitGapInr: number;
  /** A triggered stop-loss order still unfilled after this many seconds is re-priced to the bid. */
  stopRepriceSeconds: number;
  /**
   * Minutes between full reviews of an open trade (ratchet, chart stop, time stop, reversal);
   * the stop-loss order placed at BUY is still checked every 15 seconds in between.
   */
  openPositionCycleMinutes: number;
  /** ₹ per unit: sell once the option is this much above its buy price; 0 means no target. */
  takeProfitInr: number;
  /**
   * ₹ per unit: once `profitLockInr` is reached, the stop rises by this for each further step of
   * profit (with the defaults: +₹10 → the buy price, +₹15 → buy + ₹5, +₹20 → buy + ₹10 …), and
   * only that stop or the square-off can close the trade. 0 keeps a single lock at
   * `profitLockInr`.
   */
  profitStepInr: number;
  /** Once the best gain reaches this %, the exit moves up to cost plus `breakevenLockPct`. */
  breakevenActivatePct: number;
  /** Gain (%) the break-even exit keeps, enough to cover charges and the spread. */
  breakevenLockPct: number;
  trailActivatePct: number;
  trailKeepFraction: number;
  /** Larger gains keep a larger share: from `fromPct` best gain, keep at least `keep`. */
  trailTiers: ReadonlyArray<{ fromPct: number; keep: number }>;
  /** Share of the best gain kept once the index reaches a big option-seller level. */
  bigLevelKeepFraction: number;
  timeStopMinutes: number;
  timeStopMinGainPct: number;
  reversalScore: number;
  minHoldMinutes: number;
  targetNetPnlPct: number;
  strikeBand: number;
  minDelta: number;
  maxDelta: number;
  /** Contracts are ranked by how close their delta is to this (when `botTargetPremium` is null). */
  targetDelta: number;
  /**
   * The bot buys the option whose price is nearest this ₹ amount, from any strike it sees, as
   * the VWAP rider does; `strikeBand`, `minDelta` and `maxDelta` are then not used. The bot's
   * other checks (fees, room for the profit lock), its ₹ stop and its exits stay the same.
   * null: the strike closest to `targetDelta`, within `strikeBand` and the delta band.
   */
  botTargetPremium: number | null;
  maxIvToHv: number;
  maxSpreadPct: number;
  minPremium: number;
  minOptionOi: number;
  signals: SignalThresholds;
  chart: ChartParams;
  trendDay: TrendDayParams;
  rider: RiderParams;
};

export const DEFAULT_STRATEGY: StrategyParams = {
  // Replays of 10-22, 11-11 and 11-13: vote-led entries won 38% at ₹10/₹10, pullbacks 60–80%.
  entryMode: 'pullback',
  entryStartMinute: 9 * 60 + 30,
  // 45-session backtest (2026-11-23): entries from 14:00 lost ₹2,934, so the 13:55 check was the
  // last that may buy. 55-session backtest (2026-12-08): bot entries from 13:30 won 2 of 8 and
  // lost ₹3,262, so the 13:25 check is now the last.
  lastEntryMinute: 13 * 60 + 25,
  // 55-session backtest (2026-12-08): bot entries from 11:00 to 11:29 won 1 of 7 and lost
  // ₹3,666. Skipping them and entries from 13:30: +₹123,469 vs +₹116,733.
  entryBreak: { fromMinute: 11 * 60, untilMinute: 11 * 60 + 30 },
  // 55-session backtest (2026-12-08, rider on): zone trades while the 15-minute trend is flat made
  // +₹127,472 against +₹123,469; 7 trades, 4 won. Zones on every day, against the trend, lost.
  zoneReversal: { nearPct: 0.15 },
  // User, 2026-12-30: of the rider's 23 trades in December, the 5 bought where NIFTY had already
  // turned against them twice that month won 1 and lost ₹4,144.
  turnLevels: {
    approachPct: 0.25,
    awayPct: 0.5,
    nearPoints: 25,
    minTurns: 2,
    reversalPoints: 50,
    reversalMinutes: 120,
  },
  // 70-session replay (2026-12-30, 16 Sep – 29 Dec): bot alone +₹58,566 against +₹51,879 without;
  // 14 reversal trades, 9 won.
  botReversals: true,
  // 55-session backtest (2026-12-09): selling bot trades at the analyst levels made +₹131,972
  // against +₹127,472 with the rider on, +₹53,745 against +₹46,393 with it off. It sold 6 trades,
  // all winners; most of the gain is 2 days (15 and 30 Oct).
  analystLevelExit: { nearPct: 0.15 },
  // Off since 2026-11-23 (was 13:30): expiry days trade until the usual last entry time.
  expiryDayLastEntryMinute: null,
  // 39-day backtest: skipping a contract's last two sessions made +₹1,480 on weekly prices.
  minTradingDaysToExpiry: 2,
  // Off since 2026-11-23 (was 20): the 45-session backtest traded more without it.
  trendAverageDays: 0,
  squareOffMinute: 15 * 60 + 15,
  minEntryScore: 4,
  maxOpposingVotes: 1,
  // 10-day replay: 6 of 8 entries with the votes against lost; 6 of 8 with them agreeing won.
  minAgreeingScore: 1,
  // Off since 2026-11-23: with the pullback, 20-day average, expiry-day and day-lock checks off,
  // the 45-session backtest made +₹30,890 on 152 trades against +₹22,794 on 37.
  requirePullback: false,
  // Back on since 2026-11-30: a 49-session replay (real prices, after charges) made +₹46,680 with
  // it against +₹37,672 without, drawdown −₹2,396 against −₹4,476.
  blockChasing: true,
  rsiChaseLimit: 75,
  maxVixRiseForCallsPct: 8,
  // 45-session backtest (2026-11-23): a 30-minute block made +₹1,117 more than 60 minutes.
  newsLookbackMinutes: 30,
  bigLevelBufferPct: 0.15,
  // Three losing puts had 0.15–0.27% room to the put wall; no winner had less than 0.34%.
  minRewardToRisk: 2,
  maxTradesPerDay: 3,
  // 45-session backtest (2026-11-23): trades after a day's third loss lost ₹2,461.
  maxLosingTradesPerDay: 3,
  // Off since 2026-11-23 (was ₹1,500).
  dayProfitLockInr: null,
  // 45-session backtest (2026-11-23): 10 minutes made +₹34,958 against +₹35,626 at 30, with a
  // smaller worst day (−₹1,760 against −₹2,150).
  cooldownMinutes: 10,
  // Stopped trades never showed a profit; the one deep dip that recovered bottomed at −16%.
  stopLossPct: 20,
  // The premium moves ~70× the index in %, so 0.25% cost −17% on 2026-11-09; 0.15% ≈ −10%.
  // Winners' index pullbacks stayed within 0.08%.
  indexStopPct: 0.15,
  // Three trades reached +₹13 to +₹23 a unit and still closed at a loss (2026-10-23, 11-03, 11-04).
  profitLockInr: 10,
  // Once the option is ₹10 up, the stop-loss order moves to the buy price.
  profitLockStartInr: 0,
  // About ₹1,050 on a 65-unit NIFTY lot with charges; past stopped trades lost ₹1,650–3,340.
  maxRiskPerUnitInr: 15,
  // User, 2026-12-30: ₹10 was only about 16 NIFTY points on a ₹300 weekly option, less than its
  // normal swings. 65 days, 1 lot, after charges: the bot alone made +₹63,355 (54% won) against
  // +₹36,555 (42%) with ₹10; 22 to 36 points were all better than ₹10.
  stopLossNiftyPoints: 28,
  stopLossInr: 10,
  stopLimitGapInr: 5,
  stopRepriceSeconds: 5,
  // 21 real days: reviewing every 5 minutes with the ₹10 stop checked in between made +₹8,888,
  // against +₹1,226 with 1-minute reviews (the ratchet stopped selling on small dips).
  openPositionCycleMinutes: 5,
  // No target sell: the profit lock ratchets up instead (10-day replay +₹4,400 vs +₹3,751).
  takeProfitInr: 0,
  // Then ₹5 higher for every further ₹5 gain (2026-11-19).
  profitStepInr: 5,
  // Three trades reached +9% to +15% and still closed at a loss before this lock existed.
  breakevenActivatePct: 8,
  breakevenLockPct: 2,
  trailActivatePct: 10,
  trailKeepFraction: 0.5,
  trailTiers: [
    { fromPct: 25, keep: 0.65 },
    { fromPct: 40, keep: 0.75 },
  ],
  bigLevelKeepFraction: 0.8,
  timeStopMinutes: 45,
  timeStopMinGainPct: 5,
  reversalScore: 3,
  minHoldMinutes: 15,
  targetNetPnlPct: 8,
  strikeBand: 2,
  minDelta: 0.35,
  maxDelta: 0.65,
  // One strike out of the money: a ₹10 stop leaves ~25 index points instead of ~20 at 0.5.
  targetDelta: 0.4,
  // User, 2026-12-09: the bot also buys the option nearest ₹300. 55-session backtest: +₹122,580
  // against +₹131,972 (delta 0.40) with the rider on, +₹47,146 against +₹53,745 with it off.
  // Most of that gap is on History days, which replay contracts weeks from expiry; on the 11
  // live-recorded days (real weekly options) it was about even (−₹50 on, +₹959 off).
  botTargetPremium: 300,
  // 45-session backtest (2026-11-23): 1.8 made +₹35,626 against +₹29,627 at 1.4. On sharp falls
  // put prices swell to 1.4–1.8× normal swings, and 1.4 skipped those puts; 1.8 still skips the
  // most overpriced.
  maxIvToHv: 1.8,
  maxSpreadPct: 1,
  minPremium: 20,
  minOptionOi: 10_000,
  signals: {
    vwapBandPct: 0.05,
    positioningBars: 6,
    // 30-minute futures OI change: 0.3% fired on ~6% of NIFTY readings, 0.15% on ~14%.
    futuresOiChangePct: 0.15,
    futuresPriceChangePct: 0.05,
    optionFlowStrikes: 2,
    optionFlowPct: 5,
    volumeSurgeMultiple: 1.5,
    volumeValidFromMinute: 10 * 60,
    breadthUpPct: 65,
    breadthDownPct: 35,
    vixMovePct: 5,
    usdInrMovePct: 0.2,
    crudeMovePct: 1.5,
    gapPct: 0.4,
    headlineTone: 2,
  },
  chart: {
    minRewardToRisk: 1.5,
    atrPeriod: 14,
    swingBars: 2,
    stopBufferAtr: 0.25,
    minStopAtr: 1,
    levelBufferAtr: 0.3,
    burstBars: 3,
    // 2026-11-09: a 72-point fall in 15 minutes (about 7 normal swings) right before the put buy.
    maxBurstAtr: 2.5,
    confirmCloseLocation: 0.6,
    minSignalRangeAtr: 0.5,
    minSignalVolumeRatio: 1,
    trendMinutes: 15,
    trendEmaPeriod: 20,
    targetFallbackAtr: 2,
    maxTargetAtr: 3,
    maxValueGapAtr: 0.5,
    // 2026-11-05: votes +5 to +7 all day, price never back within 0.5 ATR of value, no trade.
    strongTrendScore: 5,
    strongTrendMaxValueGapAtr: 1,
  },
  // 42-session backtest (2026-11-18): breakout entries on trend days made +₹15,608 against
  // +₹7,402; the pullback rule alone had missed 43 of 44 rallies of 0.5% in 90 minutes.
  trendDay: {
    checkFromMinute: 9 * 60 + 45,
    checkUntilMinute: 10 * 60 + 30,
    checksNeeded: 3,
    breadthUpPct: 70,
    breadthDownPct: 30,
    vwapRisingBars: 6,
    trendStrengthMin: 25,
    firstHourRangeOfDayRange: 0.6,
    breakoutFromMinute: 10 * 60,
    breakoutVolumeMultiple: 1.5,
  },
  // Of 7 check times tested (10:00–13:00), all made money; 10:00 made the most (+₹41,095).
  rider: {
    enabled: false,
    checkMinute: 10 * 60,
    // 55-session replay (2026-12-07, rider on, with 2 lots on strong days): nearest ₹300 made
    // +₹216,285 against +₹190,642 at ₹200; 20% stop hits 1 against 3; worst day −₹8,321 against
    // −₹5,507. A strict "₹300 or more" lost ₹14,126: on 3 winning days no ₹300+ option passed
    // the checks. Earlier: ₹250 beat ₹200, ₹150 lost.
    targetPremium: 300,
    // 70-session replay (2026-12-29, 16 Sep – 29 Dec): 18% from the buy made +₹108,052 with the bot
    // against +₹107,167 for 20% with a −45% stop in the first 15 minutes; rider alone +₹99,365
    // against +₹97,313. No winner had dipped more than 16.8%. On calculated option prices for
    // 2015–2026 it made ₹36,305 less, ₹27,063 of that from dropping the −45% stop (within chance).
    stopLossPct: 18,
    // 50-session replay (2026-12-01, rider on): +₹82,348 against +₹80,995 with no lock, 29 green
    // and 16 red days against 25 and 20. Locks from +₹30 sold the all-day runs early (−₹18,000 to
    // −₹33,000).
    lockFromInr: 50,
    lockKeepFraction: 0.6,
    // 70-session replay (2026-12-29, 16 Sep – 29 Dec), rider + bot: +₹148,551 against +₹115,708
    // for selling at the wall (the rule from 2026-12-21) and +₹142,013 without a wall rule;
    // drawdown −₹3,741, −₹4,544 and −₹6,285. 6 Nov alone is ₹14,462 of the gain. ₹20 was the best
    // of about 80 versions tried; on calculated option prices for 2015–2026 none was clearly better.
    wallExit: { nearPct: 0.15, stopGapInr: 20 },
    // 55-session replay (2026-12-05, rider on): +₹91,777 against +₹85,644 with no hold, all from
    // 4 Dec, when the RBI decision took the call 41% down at 10:05 and back up by 10:09. The hold
    // then had only a −45% stop; since 2026-12-29 the 18% stop works in it too and would sell there.
    minHoldMinutes: 15,
    // 56-session replay (2026-12-07, rider on): +₹104,848 against +₹89,757, drawdown −₹3,704
    // against −₹5,203; 14 of 15 strong-day trades won. Each part alone: strong days +₹9,598,
    // the skip +₹5,493. On 60 days, VIX up 2%+ by 9:50 came before a trend day 11 times in 20.
    strongDayVixRisePct: 2,
    // In 5 years of NIFTY data, 0.5%+ gaps held 85% of the time; in the 55-session replay
    // (2026-12-07) all 4 extra strong-day rider trades it adds won.
    strongDayGapPct: 0.5,
    // Kept at 1 lot for now (2026-12-07). With nearest ₹300, 2 lots on strong days made +₹216,285
    // against +₹116,733 at 1 lot, but worst day −₹8,321 against −₹4,236.
    strongDayLots: 1,
    skipWhenSignalsAgainst: true,
    // 70-session replay (2026-12-29, rider + bot): +₹115,708 against +₹108,052 without, drawdown
    // −₹4,544 against −₹6,295; rider alone +₹105,988 against +₹99,365. It skipped 4 rider trades,
    // all losers. On calculated option prices for 2015–2026 it skipped 46 trades and made ₹45,618
    // more, in 9 of 12 years; 15% and 25% did about half as well.
    bigStocks: {
      sinceMinute: 9 * 60 + 30,
      minSharePct: 20,
      minStocks: 8,
      // NSE's weights of 30 Nov 2026 (55% of the index). Update them when the ten change.
      weights: {
        HDFCBANK: 11.09,
        ICICIBANK: 9.99,
        RELIANCE: 7.65,
        BHARTIARTL: 5.4,
        LT: 4.07,
        SBIN: 3.98,
        INFY: 3.46,
        AXISBANK: 3.31,
        KOTAKBANK: 3.12,
        'M&M': 2.59,
      },
    },
    // User, 2026-12-30. December, rider alone on weekly options: 17 of 20 won and +₹67,541 against
    // 16 of 23 and +₹44,453 (to 30 Dec 13:15, that day's put still open). 70 sessions, 16 Sep –
    // 29 Dec, are worse with it: rider alone +₹132,064 against +₹189,277, rider + bot +₹153,677
    // against +₹199,827, both with `botReversals`. On strong days (19 and 20 Nov) it holds back
    // trades that ran most of the day.
    blockAtTurnLevels: true,
    exitCheckMinutes: [0, 30],
    // 69-session replay (2026-12-29, rider + bot): +₹107,768 against +₹105,780 without, drawdown
    // −₹6,651 against −₹8,692; 7 rider trades sold earlier, all losers either way. Checks every 5
    // minutes all day made +₹106,460, and over 12 years of calculated prices they added nothing.
    extraExitChecks: [15, 20, 25],
    // 15:10: cash trading in F&O stocks moves to the closing auction at 15:15.
    squareOffMinute: 15 * 60 + 10,
    maxTradesPerDay: 1,
    // 70-session replay (2026-12-29, 16 Sep – 29 Dec), rider + bot: +₹198,524 against +₹148,551
    // without it, drawdown −₹3,741 both times; 21 second trades, 16 won. Nearest ₹300 made
    // +₹206,766 with drawdown −₹4,634, but a full stop-loss there costs about ₹3,500 instead of
    // ₹2,400. Picked after comparing more than 30 rules, so expect less.
    secondTrade: { checkMinute: 12 * 60, targetPremium: 200 },
  },
};

/** Settings the session review may suggest changing, one step at a time. */
export const TUNABLE_PARAMS = [
  'stopLossPct',
  'trailKeepFraction',
  'timeStopMinutes',
  'minEntryScore',
  'maxOpposingVotes',
  'entryStartMinute',
  'lastEntryMinute',
  'maxLosingTradesPerDay',
  'maxVixRiseForCallsPct',
  'maxIvToHv',
  'rsiChaseLimit',
  'newsLookbackMinutes',
] as const;

export type TunableParam = (typeof TUNABLE_PARAMS)[number];

export type ParamLimit = { min: number; max: number; step: number; label: string };

export const PARAM_LIMITS: Record<TunableParam, ParamLimit> = {
  stopLossPct: { min: 15, max: 40, step: 5, label: 'Stop-loss on the option price (%)' },
  trailKeepFraction: {
    min: 0.3,
    max: 0.8,
    step: 0.1,
    label: 'Share of the best gain the trailing stop protects',
  },
  timeStopMinutes: { min: 30, max: 120, step: 15, label: 'Minutes before a flat trade is closed' },
  minEntryScore: { min: 3, max: 6, step: 1, label: 'Signals needed to buy (out of 8)' },
  maxOpposingVotes: { min: 0, max: 1, step: 1, label: 'Opposing signals allowed when buying' },
  entryStartMinute: { min: 570, max: 630, step: 15, label: 'Earliest time for a new trade' },
  lastEntryMinute: { min: 780, max: 885, step: 15, label: 'Latest time for a new trade' },
  maxLosingTradesPerDay: {
    min: 1,
    max: 3,
    step: 1,
    label: 'Losing trades before stopping for the day',
  },
  maxVixRiseForCallsPct: {
    min: 4,
    max: 12,
    step: 2,
    label: 'Fear-index rise (%) that blocks calls',
  },
  maxIvToHv: { min: 1.1, max: 2, step: 0.1, label: 'Most expensive option allowed (IV/HV)' },
  rsiChaseLimit: { min: 65, max: 85, step: 5, label: 'Momentum level treated as chasing' },
  newsLookbackMinutes: {
    min: 15,
    max: 60,
    step: 15,
    label: 'Minutes a major headline blocks new trades',
  },
};

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Defaults plus the two settings that already come from the environment. */
export function strategyParams(env: {
  minHoldMinutes?: number | undefined;
  targetNetPnlPct?: number | undefined;
}): StrategyParams {
  return {
    ...DEFAULT_STRATEGY,
    minHoldMinutes: positiveOr(env.minHoldMinutes, DEFAULT_STRATEGY.minHoldMinutes),
    targetNetPnlPct: positiveOr(env.targetNetPnlPct, DEFAULT_STRATEGY.targetNetPnlPct),
  };
}

export function tunableValues(params: StrategyParams): Record<TunableParam, number> {
  return Object.fromEntries(TUNABLE_PARAMS.map((key) => [key, params[key]])) as Record<
    TunableParam,
    number
  >;
}

/** Short fingerprint stored on every decision so results can be split by settings. */
export function paramsVersion(params: StrategyParams): string {
  return createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 8);
}
