# Zone reversals

A bot entry for sideways markets. Code: [src/strategy/zoneReversal.ts](../src/strategy/zoneReversal.ts);
setting: `zoneReversal` in [src/strategy/params.ts](../src/strategy/params.ts); levels:
[data/analyst-levels.json](../data/analyst-levels.json).

## Rules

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
- **Contract, stop and exits:** the bot's own: 1 lot, strike closest to delta 0.40, ₹10 stop,
  profit lock, chart stop, and the trend-reversal exit if the 15-minute trend turns against it.
- **Records:** a zone trade is a bot trade (`setup: 'bot'`). Its BUY says why in plain words
  and carries `entry.zone` in the snapshot. A SKIP on a flat trend ends with a "Zone check: …"
  sentence.
- **Off:** `zoneReversal: null` in `DEFAULT_STRATEGY`.

## Weekly update (each weekend)

Add the coming week to `data/analyst-levels.json`, keyed by its Monday. Each level is
`[low, high]`; a single level is written twice, `[26000, 26000]`.

```json
"2026-12-14": { "source": "Choice Broking weekly, 12 Dec 2026", "resistance": [[26000, 26150]], "support": [[25000, 25300]] }
```

The file is read once a day. With no entry for the week, or a broken file (a warning is
logged), only the open-interest zones are used.

## Backtest (55 sessions, Sep–Dec 2026, real option prices, after charges)

| | Total | Bot | Max drawdown |
|---|---|---|---|
| Before (rider on) | +₹123,469 | 35 of 76 won, +₹22,647 | −₹5,101 |
| With zone reversals (rider on) | +₹127,472 | 37 of 79 won, +₹26,650 | −₹5,101 |
| Before (rider off) | +₹41,260 | 54 of 116 won | −₹3,927 |
| With zone reversals (rider off) | +₹46,393 | 58 of 121 won | −₹2,700 |

7 zone trades with the rider on, 4 won, +₹5,422. The sample is small: without 9 Oct the gain is
+₹1,957. Zones on every day, against the trend, lost (bot alone −₹13,586); zones only, without
the bot's own entries, lost ₹25,000–32,000.
