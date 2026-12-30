# Zone reversals, level reversals and the analyst-level sale

Two uses of the weekly analyst levels: an entry for sideways markets (below), and selling bot
trades at the levels ([Analyst-level sale](#analyst-level-sale-bot-trades-only)). The bot's
[reversal trades where NIFTY already turned](#reversal-trades-where-nifty-already-turned) find their
levels in this month's prices.

## Zone reversals

A bot entry for sideways markets. Code: [src/strategy/zoneReversal.ts](../src/strategy/zoneReversal.ts);
setting: `zoneReversal` in [src/strategy/params.ts](../src/strategy/params.ts); levels:
[data/analyst-levels.json](../data/analyst-levels.json).

### Rules

- **When:** only when the bot's own entry check skipped for one reason, that the 15-minute trend
  is flat. The entry times (9:30–13:25, break 11:00–11:29), the 3-trade and 3-loss limits and
  the 10-minute cooldown all still apply. When the trend is up or down, nothing changes.
- **Put:** NIFTY is at a resistance zone and the last 5-minute candle pattern turns down
  (for example a bearish engulfing or three falling closes).
- **Call:** NIFTY is at a support zone and the last 5-minute candle pattern turns up.
- **At a zone:** within 0.15% of the price (`zoneReversal.nearPct`), about 38 points at 25,500.
  No trade when NIFTY is at a support and a resistance at once.
- **Zones:**
  - last week's major levels from the weekend analyst lists, in `data/analyst-levels.json`;
  - today's biggest open-interest build-up: the call strike with the largest rise at or above
    the price is resistance; the put strike with the largest rise at or below it is support.
- **Contract, stop and exits:** the bot's own: 1 lot, the option priced nearest ₹300
  (`botTargetPremium`), ₹10 stop, profit lock, chart stop, and the trend-reversal exit if the
  15-minute trend turns against it.
- **Records:** a zone trade is a bot trade (`setup: 'bot'`). Its BUY says why in plain words
  and carries `entry.zone` in the snapshot. A SKIP on a flat trend ends with a "Zone check: …"
  sentence.
- **Off:** `zoneReversal: null` in `DEFAULT_STRATEGY`.

## Reversal trades where NIFTY already turned

A bot entry since 2026-12-30. Code: [src/strategy/turnLevels.ts](../src/strategy/turnLevels.ts);
settings: `botReversals` and `turnLevels` in [src/strategy/params.ts](../src/strategy/params.ts).

- **The level:** NIFTY is within 25 points of two or more highs where it turned down this month, or
  of two or more lows where it turned up. What counts as a turn is in
  [vwap-rider.md](vwap-rider.md#rules). Where it has both there is no side to wait for.
- **The trade:** at a check without an open trade NIFTY stood at such a level, and within 2 hours it
  has moved 50 points away: down from the highs, then a put; up from the lows, then a call. The
  newest such check counts, and each turn is bought once.
- **Order:** it is looked for last at every cycle (every 5 minutes): after the rider, the bot's own
  entry and the zone reversals above. Those stay as they are, so the bot may still buy a call itself
  where the rider is held back.
- **Contract, stop and limits:** the bot's own: 1 lot, the option priced nearest ₹300, ₹10 stop,
  9:30–13:25 with the break, 3 trades and 3 losses a day, the 10-minute cooldown.
- **Exits:** the bot's own, but not the trend-reversal exit: such a trade starts against the
  15-minute trend and would be sold at once.
- **Missing data:** if NIFTY's 1-minute candles cannot be read, there are no such trades and a
  warning is logged. Recordings from before 2026-12-30 do not have the month's candles.
- **Records:** a bot trade (`setup: 'bot'`) whose BUY says why and carries `entry.reversal`. The turn
  waited for is stored with every row (`waitingReversals`), so a restart keeps it.
- **Off:** `botReversals: false` in `DEFAULT_STRATEGY`.

Backtest (70 sessions, 16 Sep – 29 Dec, real option prices, 1 lot, after charges): bot alone
+₹58,566 (75 of 157 won) against +₹51,879 (71 of 154 won); 14 reversal trades, 9 won. With the rider
on: 11 reversal trades, 6 won, +₹10,184.

## Analyst-level sale (bot trades only)

Code: [src/strategy/analystLevelExit.ts](../src/strategy/analystLevelExit.ts); setting:
`analystLevelExit` in [src/strategy/params.ts](../src/strategy/params.ts).

- **At the buy:** the bot notes the nearest analyst zone ahead of NIFTY: the next zone above for
  a call (its lower edge), the next zone below for a put (its upper edge). A zone NIFTY is
  already at or inside (within 0.15%) is skipped, and the next one is used. With no zone ahead
  (or no levels for the week) there is no level sale.
- **The sale:** once NIFTY is within 0.15% of that edge (`analystLevelExit.nearPct`), the trade
  is sold at the bid, whatever the option price and even after the profit lock has armed. It is
  checked every 15 seconds and at every 5-minute review, after the stop-loss order.
- **Records:** the BUY says "Also sold, whatever the option price, if NIFTY rises to …, near the
  analyst resistance …" and carries `entry.levelTarget`; the EXIT reason is `analyst-level`. A
  trade restored after a restart keeps its zone.
- **VWAP rider:** not affected; its trades are never sold at an analyst zone. They have their own
  rule at the option wall ([vwap-rider.md](vwap-rider.md)).
- **Off:** `analystLevelExit: null` in `DEFAULT_STRATEGY`.

Backtest (55 sessions, 2026-12-09): rider on +₹131,972 vs +₹127,472; rider off +₹53,745 vs
+₹46,393. It sold 6 trades, all winners; 4 days better, 1 worse (1 Dec −₹330). Most of the gain
is 2 days (15 and 30 Oct), where the early sale changed the next trades. NIFTY came within 0.15%
of a zone on 29 of 55 days, but a bot trade was rarely open towards it. Report:
History/live-days/BOT-LEVEL-EXIT-STOP15.md.

## Weekly update (each weekend)

Add the coming week to `data/analyst-levels.json`, keyed by its Monday. Each level is
`[low, high]`; a single level is written twice, `[26000, 26000]`.

```json
"2026-12-14": { "source": "Choice Broking weekly, 12 Dec 2026", "resistance": [[26000, 26150]], "support": [[25000, 25300]] }
```

The file is read once a day. With no entry for the week, or a broken file (a warning is
logged), zone reversals use only the open-interest zones and no trade is sold at a level.

## Zone reversal backtest (55 sessions, Sep–Dec 2026, real option prices, after charges)

| | Total | Bot | Max drawdown |
|---|---|---|---|
| Before (rider on) | +₹123,469 | 35 of 76 won, +₹22,647 | −₹5,101 |
| With zone reversals (rider on) | +₹127,472 | 37 of 79 won, +₹26,650 | −₹5,101 |
| Before (rider off) | +₹41,260 | 54 of 116 won | −₹3,927 |
| With zone reversals (rider off) | +₹46,393 | 58 of 121 won | −₹2,700 |

7 zone trades with the rider on, 4 won, +₹5,422. The sample is small: without 9 Oct the gain is
+₹1,957. Zones on every day, against the trend, lost (bot alone −₹13,586); zones only, without
the bot's own entries, lost ₹25,000–32,000.
