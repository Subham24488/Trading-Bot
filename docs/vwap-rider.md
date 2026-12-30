# VWAP rider

A second setup beside the bot's own entries, built to ride rallies the bot's ₹ profit lock sells
early. Code: [src/strategy/vwapRider.ts](../src/strategy/vwapRider.ts); settings: `rider` in
[src/strategy/params.ts](../src/strategy/params.ts).

## Rules

- **When:** the 10:00 IST cycle (one that runs up to 4 minutes late still counts), also while a bot
  trade is open, one trade a day. With no trade open it gets the first look; when it does not buy,
  the bot's own entry check runs as usual. A second trade can follow at 12:00, see below.
- **Second trade at 12:00** (2026-12-29, `rider.secondTrade`): bought only while the 10:00 trade is
  still open, and only in its direction (a call beside a call, a put beside a put).
  - **Order:** at the 12:00 cycle (up to 4 minutes late still counts) the 10:00 trade is reviewed
    first. If that review sells it, or its stop-loss has just triggered, there is no second trade.
  - **Buy:** the same rules as at 10:00 (side of VWAP, signals not against, big stocks from 9:30 to
    12:00), but the option nearest ₹200 (`rider.secondTrade.targetPremium`), so a full stop-loss
    costs about ₹2,400 instead of ₹3,500. 1 lot; with both open, 2 lots are held.
  - **Exits:** its own 18% stop-loss, minimum hold, profit lock, option-wall stop-loss,
    average-price checks and 15:10. Selling one trade does not touch the other.
  - **The bot:** buys nothing until both are sold.
  - **Records:** each trade has its own trade id (`tuuid`) on its BUY, HOLD and EXIT rows, so both
    are found again after a restart, even if they hold the same option. When the second trade is not
    bought, only the full log (`LOG_LEVEL=debug`) says why (`VWAP rider: no second trade.`).
  - **Off:** `secondTrade: null`.
  - **Results:** see [Second trade: results](#second-trade-results).
- **Side:** calls when the NIFTY future is above today's VWAP, puts when below; no trade when it
  sits exactly on VWAP or the data is missing.
- **Signals against:** no rider trade when the 8 market signals point against that side (a
  negative score for calls, positive for puts; `rider.skipWhenSignalsAgainst`). The bot's own
  entry check runs instead.
- **Big stocks** (2026-12-29): no rider trade when less than 20% of the ten biggest NIFTY stocks,
  counted by index weight, has moved the trade's way since 9:30: up for a call, down for a put
  (`rider.bigStocks`). The bot's own entry check runs instead.
  - **Prices:** the last ones before 9:30 and before 10:00 (12:00 for the second trade), from Kite's
    1-minute candles. They are read only when the rider is about to buy, which takes 3 to 6 seconds.
  - **Missing data:** with fewer than 8 of the ten readable, the rider trades without this rule and
    the log says so.
  - **Records:** the BUY stores the share that moved its way (`entry.bigStocksPct`). When the rule
    stops the rider, the full log (`LOG_LEVEL=debug`) says `big-stocks-against`, and the 10:00 SKIP
    says it in plain words.
  - **Weights:** NSE's of 30 Nov 2026. Update `rider.bigStocks.weights` when the ten change.
  - **Off:** `bigStocks: null`.
  - **Results:** see [Big-stocks rule: results](#big-stocks-rule-results).
- **Where NIFTY already turned** (2026-12-30, `rider.blockAtTurnLevels`): at 10:00 and 12:00 the
  rider buys no call when NIFTY is within 25 points of two or more highs where it turned down this
  month, and no put within 25 points of two or more lows where it turned up. The bot's own entry
  check runs instead. Code: [src/strategy/turnLevels.ts](../src/strategy/turnLevels.ts); settings:
  `turnLevels` in `params.ts`.
  - **Such a high:** NIFTY rose at least 0.25% to it and then fell at least 0.5% before it was above
    it again. A low is the other way round. Only earlier days of the same calendar month count, so
    on the first trading day of a month there are none, and the rider trades as without this rule.
  - **Reversal trade:** after a block the rider waits up to 2 hours. Once NIFTY has moved 50 points
    the other way it buys that side: a put after a held-back call, a call after a held-back put.
    It looks at every cycle (every 5 minutes), only while no rider trade is open, and tries once per
    block, so there are still at most two rider trades a day. The option is the one the held-back
    trade would have looked for (nearest ₹300, or ₹200 after a 12:00 block), and all exits below
    apply. The signals, the big stocks and these levels are not checked for it.
  - **At 12:00:** a reversal trade that is still open counts as the first trade, so a second one can
    follow in its direction.
  - **Missing data:** if NIFTY's 1-minute candles cannot be read, the rider trades without this rule
    and a warning is logged. Recordings from before 2026-12-30 do not have the month's candles, so
    their replays trade without it too.
  - **Records:** the 10:00 SKIP names the levels and what the rider waits for; for 12:00 only the
    full log (`LOG_LEVEL=debug`) does, as `turn-level`. The BUY of a reversal says why and carries
    `entry.reversal`. The turn waited for is stored with every row (`waitingReversals`), so a
    restart keeps it.
  - **Off:** `blockAtTurnLevels: false` turns off the block and the reversal trade.
  - **Results:** see [Where NIFTY already turned: results](#where-nifty-already-turned-results).
- **Strong day:** India VIX up 2% or more since yesterday's close at the check
  (`rider.strongDayVixRisePct`), or NIFTY opened 0.5% or more away from yesterday's close either
  way (`rider.strongDayGapPct`), with the signals not against the side. A strong-day trade is
  not sold on the VWAP check; the hold, the stops, the profit lock and 15:10 still apply. It is
  bought with `rider.strongDayLots` lots: **1 for now** (2026-12-07). Set to 2, P&L, charges and
  the stored `lotSize` count all 130 units. `strongDayGapPct: 0` drops the gap part. 55-session
  replay (2026-12-07, rider on, nearest ₹300): +₹216,285 with 2 lots on strong days against
  +₹116,733 always at 1 lot; worst day −₹8,321 against −₹4,236. A 2-lot buy of a ₹300 option
  needs about ₹39,000. The flag is
  stored on the BUY (`riderStrongDay`), so a restart keeps it. `strongDayVixRisePct: 0` turns it
  off. 56-session replay (2026-12-07, rider on), both rules: +₹104,848 against +₹89,757,
  drawdown −₹3,704 against −₹5,203; 14 of 15 strong-day trades won. On 60 days, VIX up 2% or
  more by 9:50 came before a trend day 11 times in 20 (28% of all days were trend days).
- **Contract:** the ask nearest ₹300 (`rider.targetPremium`; was ₹200 until 2026-12-07) that
  passes the price, spread, open-interest and IV checks
  (`buildCandidates` with `rankBy: 'premium'`); no delta band, fee target or chart plan.
  Since 2026-12-09 the bot also buys the option nearest ₹300 (`botTargetPremium`), but keeps
  its fee target, profit-lock room check and own stop ([28 NIFTY points](zone-reversal.md#the-bots-stop-loss));
  `botTargetPremium: null` goes back to the strike closest to delta 0.40.
- **Option wall** (stop-loss instead of a sale since 2026-12-29): the option wall is the strike
  with the most open interest: the call wall for a call, the put wall for a put. At each 5-minute
  review with NIFTY within 0.15% of that strike (`rider.wallExit.nearPct`), or past it, the
  stop-loss moves up to ₹20 under the option's price (`rider.wallExit.stopGapInr`), also inside the
  minimum hold. If the wall breaks, the trade goes on; if it holds, the stop-loss sells it.
  - **Only up:** the stop-loss never moves down. The highest of the three counts: 18% under the buy
    price, the profit lock, or this one. All other exits stay as they are.
  - **Speed:** it moves at the 5-minute reviews only, but like every stop-loss it is checked every
    15 seconds. Prices from before it moved do not sell the trade, also after a restart.
  - **The wall moves:** it is noted at the buy and read again at every 5-minute review, and the
    newest one counts. When it comes to where NIFTY already is, the stop-loss moves up at that
    review.
  - **No wall:** a wall NIFTY was already at (within 0.15%) or past at the buy is not used. A new
    one that appears later is.
  - **Missing data:** if the wall cannot be read, or a strike's open interest is missing, the last
    wall stays.
  - **Records:** the BUY names the wall (`entry.wallTarget`); each HOLD names the current one, and
    the one before when it has moved (`position.wallTarget`), and the stop-loss set there
    (`position.wallStop`); both are also used after a restart. When that stop-loss sells, the EXIT
    reason is `option-wall`.
  - **Off:** `wallExit: null`.
  - **Results:** see [Option wall: results](#option-wall-results).
- **Stop-loss** (18% since 2026-12-29, was 20%): a stop-loss order 18% under the buy price
  (`rider.stopLossPct`), from the moment of the buy. See [18% stop: results](#18-stop-results).
- **Minimum hold:** for the first 15 minutes after the buy (`rider.minHoldMinutes`) only that
  stop-loss, or the one moved up at the option wall, can sell it; the profit lock and the VWAP
  check wait. When the hold ends, a price from inside it cannot sell at the profit lock.
  `minHoldMinutes: 0` turns it off. Until 2026-12-29 the hold had only an emergency stop 45% under
  the buy price: on 4 Dec the RBI decision took the call 41% down at 10:05 and back by 10:09, and
  that hold kept it (+₹6,133 in the replay of 2026-12-05). The 18% stop would sell in such a dip.
- **Exits after the hold, first of:** the stop-loss order, 18% under the buy price until the option
  is ₹50 up, then at 60% of its best gain kept (`profit-lock`), or at the option wall's stop-loss
  while that is higher (`option-wall`); the future being on the wrong side of VWAP at :00 or :30, or
  at one of the extra checks below (`vwap-cross`, not on a strong day); 15:10. The best price moves
  at the 5-minute reviews, the order is checked every 15 seconds, and a raised stop counts only for
  prices after the raise, also after a restart. The lock is `rider.lockFromInr` /
  `rider.lockKeepFraction`; `lockFromInr: 0` turns it off. 50-session replay (2026-12-01, rider on):
  +₹82,348 with the lock against +₹80,995 without, 29 green and 16 red days against 25 and 20; locks
  from ₹30 cost ₹18,000–33,000 by selling the all-day runs early.
- **Extra average-price checks** (2026-12-29): the same VWAP check also runs 15, 20 and 25 minutes
  after the buy (`rider.extraExitChecks`): at 10:15, 10:20 and 10:25 for the 10:00 trade, and at
  12:15, 12:20 and 12:25 for the second. A turn soon after the buy is then sold before the next
  half-hour mark. Never on a strong day. For this check the 15-minute hold is counted in clock
  minutes, so a 10:15 review that starts a few milliseconds early still counts; the stops keep the
  exact time.
  `extraExitChecks: []` turns them off. See [Extra checks: results](#extra-average-price-checks-results).
- **Beside the bot** (2026-12-30): an open bot trade never holds back the rider. Its 10:00, 12:00 and
  reversal trades are all bought beside it, each with its own trade id and exits, even in the same
  option.
  - **How many at once:** up to three trades (one bot, two rider), about ₹52,000 at 1 lot each. A
    call and a put can be open together. In the 65 recorded days that never happened, and three
    trades were open at once on one day only.
  - **The other way round** nothing changed: the bot buys nothing while a rider trade is open.
  - **No SKIP:** one is stored only while no trade is open. When the rider does not buy beside a bot
    trade, only the full log (`LOG_LEVEL=debug`) says why.
  - **Limits:** rider trades do not count toward the bot's trade or loss limits or its day net. The
    bot's 10-minute cooldown never blocks the rider's 10:00 buy (live on 23 Dec: a bot trade was
    stopped out at 9:52 and the rider still bought at 10:00); a rider sale does start the bot's
    cooldown.
  - **Results:** see [Beside the bot: results](#beside-the-bot-results).
- **Records:** `setup: 'vwap-rider'` on the BUY and position snapshots, so a restart keeps the
  rider's rules; rationales say "the day's average traded price" instead of "VWAP".

## Switching it on

| `.env`                                     | Effect                                                    |
| ------------------------------------------ | --------------------------------------------------------- |
| `RIDER_ENABLED=false` (default)            | Off.                                                      |
| `RIDER_ENABLED=true`, `TRADING_MODE=paper` | On.                                                       |
| `RIDER_ENABLED=true`, `TRADING_MODE=live`  | Stays off (a warning is logged) unless `RIDER_LIVE=true`. |

Restart the server after changing `.env`. With `LOG_LEVEL=debug` the start-up log says `VWAP rider is
on.` when it runs.
Replays (`POST /api/v1/llm/simulate/decisions/start`) follow the same switches.

## Evidence so far (2026-11-30)

45 recorded sessions (16 Sep–19 Nov 2026), real Zerodha 1-minute option prices, 1 lot, after
charges, replayed through `SimulationService`:

|             | Trades | Net      | Max drawdown | Worst day |
| ----------- | ------ | -------- | ------------ | --------- |
| Bot alone   | 104    | +₹34,958 | −₹3,986      | −₹1,760   |
| Bot + rider | 100    | +₹59,621 | −₹7,002      | −₹3,863   |
| ↳ rider     | 29     | +₹45,970 |              |           |

Limits: one short, trending window; most profit from a few days (6 Nov +₹13,510, 19 Nov
+₹10,177); the recorded options were 2–9 weeks from expiry, while live trades use the nearest
weekly with at least 2 trading days left, so time decay will cost more; 10:00 was the best of 7
check times tried.

## Option wall: results

Real option prices, 1 lot, after charges, 70 sessions, 16 Sep – 29 Dec (2026-12-29; 8–11 Dec with
monthly options).

|                                             | Rider + bot               | Max drawdown | Rider alone              |
| ------------------------------------------- | ------------------------- | ------------ | ------------------------ |
| Sold at the wall (21–29 Dec)                | +₹115,708 (81 of 153 won) | −₹4,544      | +₹105,988 (40 of 54 won) |
| No wall rule (`wallExit: null`)             | +₹142,013 (77 of 141 won) | −₹6,285      | +₹130,189 (40 of 54 won) |
| **Stop ₹20 under the option's price (now)** | +₹148,551 (78 of 143 won) | −₹3,741      | +₹138,676 (41 of 54 won) |

With the bot on, 20 days changed against the sale at the wall: 12 better and 8 worse, none of the 8
by more than ₹1,300. A wall that breaks earns more: 6 Nov alone is ₹14,462 of the gain, and 8, 19
and 21 Oct ₹4,200–4,800 each. December with the rider's real weekly options, rider alone: +₹36,203
against +₹30,948, almost all of it from 10 Dec.

Expect less than this: ₹20 was the best of about 80 versions. On calculated option prices for 12
older years (2015 – 15 Sep 2026), with NIFTY's round hundreds in place of the real walls, ₹20 made
₹46,790 less than the sale and ₹25 made ₹38,022 more, both within chance. Report:
History/dec-analysis/RIDER-STOP-AT-OPTION-WALL-DEC-2026-12-29.md.

The sale at the wall sold big runs early when the wall moved nearer to the price
(History/dec-analysis/RIDER-WALL-MOVING-2026-12-21.md).

## Second trade: results

Real option prices, 1 lot per trade, after charges, 70 sessions, 16 Sep – 29 Dec (2026-12-29; 8–11
Dec with monthly options).

|                                     | Rider + bot               | Max drawdown | Rider alone              |
| ----------------------------------- | ------------------------- | ------------ | ------------------------ |
| Only the 10:00 trade                | +₹148,551 (78 of 143 won) | −₹3,741      | +₹138,676 (41 of 54 won) |
| **Second trade nearest ₹200 (now)** | +₹198,524 (94 of 164 won) | −₹3,741      | +₹189,277 (59 of 80 won) |
| Second trade nearest ₹300           | +₹206,766 (94 of 164 won) | −₹4,634      | +₹197,759 (59 of 80 won) |

With the bot on there were 21 second trades: 16 won, +₹49,973 together, and no bot trade was
delayed. The five losses came to ₹8,417. December with the rider's weekly options (8–11 Dec partly
estimated), rider alone: +₹46,487 (16 of 22 won) against +₹36,203 (12 of 17 won).

Expect less than this:

- The best five trades made ₹33,548 of the ₹49,973, 6 Nov alone ₹12,874.
- The rule was picked after comparing more than 30.
- In September and October the recorded options rarely go down to ₹200; those trades cost up to ₹299.
- On calculated option prices for 12 older years (2015 – 15 Sep 2026), noon trades bought while the
  10:00 trade was open made ₹347 each, other noon trades ₹161. That gap is within chance.
- If both trades stop out on one day it costs about ₹6,100. That did not happen in the 70 sessions:
  on all 21 days the 10:00 trade ended in profit.

Only in the direction of the 10:00 trade: the other direction came up 3 times and lost each time
(−₹8,381 nearest ₹300). Reports: History/dec-analysis/RIDER-NOON-TRADE-NEAR-200-DEC-2026-12-29.md and
RIDER-TWO-TRADES-10-AND-12-CURRENT-RULES-2026-12-29.md.

## Extra average-price checks: results

Real option prices, 1 lot, after charges, 69 sessions, 16 Sep – 28 Dec (2026-12-29).

|                                       | Rider + bot               | Max drawdown | Rider alone             |
| ------------------------------------- | ------------------------- | ------------ | ----------------------- |
| Without the extra checks              | +₹105,780 (78 of 152 won) | −₹8,692      | +₹95,662 (40 of 57 won) |
| **Also at 10:15, 10:20, 10:25 (now)** | +₹107,768 (78 of 153 won) | −₹6,651      | +₹99,401 (40 of 57 won) |
| Every 5 minutes all day               | +₹106,460 (78 of 154 won) | −₹6,651      | +₹94,623 (39 of 57 won) |

Seven rider trades were sold earlier, all of them losers either way. Two days (4 Nov, 17 Dec) make
the whole gain, so expect smaller losses on days that turn, not much extra profit. Over 12 years of
calculated option prices the three checks were better in 10 of 12 yearly periods; checks all day
added nothing. Report: History/dec-analysis/RIDER-THREE-EXTRA-CHECKS-2026-12-29.md.

## 18% stop: results

Real option prices, 1 lot, after charges, 70 sessions, 16 Sep – 29 Dec (2026-12-29; the last day
to 13:52).

|                                          | Rider + bot               | Rider alone             |
| ---------------------------------------- | ------------------------- | ----------------------- |
| 20%, only a 45% stop in the first 15 min | +₹107,167 (80 of 157 won) | +₹97,313 (40 of 58 won) |
| **18% from the buy (now)**               | +₹108,052 (80 of 157 won) | +₹99,365 (40 of 58 won) |

Six rider-alone trades changed (three with the bot), all losers either way, each ₹100–410 smaller. No winner had
dipped more than 16.8% under its buy price, and no trade fell 18% in its first 15 minutes, so the
recorded days do not test the missing 45% stop. On calculated option prices for 2,811 days
(2015 – 15 Sep 2026) the new rule made ₹36,305 less than the old one, ₹27,063 of it from the
first 15 minutes; that is within chance, and it was better in 6 of 12 years. Report:
History/dec-analysis/RIDER-BEST-STOP-LOSS-2026-12-29.md.

## Big-stocks rule: results

Real option prices, 1 lot, after charges, 70 sessions, 16 Sep – 29 Dec (2026-12-29; the last day
to 13:52), still selling at the option wall.

|                                  | Rider + bot               | Max drawdown | Rider alone              |
| -------------------------------- | ------------------------- | ------------ | ------------------------ |
| Without the rule                 | +₹108,052 (80 of 157 won) | −₹6,295      | +₹99,365 (40 of 58 won)  |
| **Skipped when under 20% (now)** | +₹115,708 (81 of 153 won) | −₹4,544      | +₹105,988 (40 of 54 won) |

It skipped four rider trades, all losers: 21 Sep, 23 Sep, 4 Nov and 28 Dec. With the bot on, only
the last three count: on 21 Sep the bot already had a trade open. Four trades are few, and this was
the best of 75 rules of its kind, so expect less than this. On calculated option prices for 12 older
years (2015 – 15 Sep 2026) it skipped 46 trades and made ₹45,618 more, better in 9 of 12 years; 15%
and 25% did about half as well. Report: History/dec-analysis/RIDER-REDUCE-LOSSES-DEC-2026-12-29.md.

## Where NIFTY already turned: results

Real option prices, 1 lot per trade, after charges (2026-12-30).

|                                        | Without                   | **With the block and the reversal (now)** |
| -------------------------------------- | ------------------------- | ----------------------------------------- |
| December, rider alone, weekly options  | +₹44,453 (16 of 23 won)   | +₹67,541 (17 of 20 won)                   |
| 70 sessions, 16 Sep – 29 Dec, with bot | +₹198,524 (94 of 164 won) | +₹153,677 (86 of 163 won)                 |
| ↳ max drawdown                         | −₹3,741                   | −₹4,342                                   |
| 70 sessions, rider alone               | +₹189,277 (59 of 80 won)  | +₹132,064 (46 of 63 won)                  |

- **Better in December:** it held back five trades, four losers and one winner (−₹4,144 together).
  The December row runs to 30 December 13:15 and counts that day's put, still open then, at
  +₹16,809. Without that day it is +₹50,731 against +₹46,487, and the rule was thought of after
  seeing it.
- **Worse over the 70 sessions:** ₹27,956 of the ₹44,847 lost is 19 and 20 November, two strong up
  days: the 10:00 call was held back, and without it there was no 12:00 call either.
- **The bot's reversal trades** ([zone-reversal.md](zone-reversal.md)) are in the "now" rows with the
  bot. With only those and this rule off, the 70 sessions make +₹199,827 (95 of 168 won).
- **Older years:** on calculated option prices for 12 years (2015 – 15 Sep 2026) the block cost
  ₹182,362, and the reversal trades won back about ₹113,000 of it.

Reports: History/dec-analysis/RIDER-ZONE-RULE-SAME-MONTH-DEC-2026-12-30.md and
RIDER-ZONE-REVERSAL-TRADE-DEC-2026-12-30.md.

## Beside the bot: results

1 lot per trade, after charges, 65 trading days, 16 Sep – 29 Dec (2026-12-30), with the bot's stop at
28 NIFTY points in both rows. September and October are on calculated prices of the weekly options,
because the options recorded then were weeks from expiry; since November the prices are real.

|                                  | Rider + bot                | Max drawdown | Since November            |
| -------------------------------- | -------------------------- | ------------ | ------------------------- |
| Rider waited for the bot's trade | +₹139,612 (95 of 170 won)  | −₹6,463      | +₹101,716 (55 of 98 won)  |
| **Bought beside it (now)**       | +₹143,987 (100 of 178 won) | −₹9,554      | +₹104,270 (57 of 101 won) |

- **What changed:** 13 more rider trades, 7 won, +₹4,807 together. The rider now makes exactly the
  trades it makes with the bot off. The bot made 9 trades fewer and 4 others, about even.
- **About even, really:** 5 of the 10 changed days were better and 5 worse, and 10 December alone is
  ₹6,704 of the gain. The deeper drawdown is 12 and 16 November: two calls that lost ₹3,500 each,
  which an open bot trade used to prevent.

Report: History/dec-analysis/BOT-STOP-28-POINTS-AND-RIDER-BESIDE-BOT-2026-12-30.md.

## Paper trading and go/no-go

1. Set `RIDER_ENABLED=true` with `TRADING_MODE=paper` and run at least **20 sessions**.
2. Review them with `POST /trading/session-review`: the summary has a "By setup" line, and
   `trades[].setup` marks each trade. Rider trades are not used to tune the bot's settings.
3. **Go** to live only if all hold over those sessions:
   - rider net is positive after charges;
   - its worst day is within ₹4,500 a lot;
   - it beat the bot trades it blocked (in the replay those were worth ₹18,856 over 45 sessions);
   - no sign that weekly-expiry decay eats the winners (compare rider P&L on Mon–Tue entries,
     which use next week's contract, with Wed–Fri).
4. Live: `RIDER_LIVE=true`, 1 lot, reviewed again after 20 more sessions.
