# Plan: real orders on Zerodha (Kite) for the rider and the bot

> **Status (2026-12-07):**
> - **Part A (siren): built.** See [src/services/siren.ts](../src/services/siren.ts).
> - **Part B (real orders): plan only, not built yet.** Nothing for real orders has changed in the code, `.env` or database.

## Part A: loud siren on every BUY and EXIT (user, 7 Dec)

**What you hear**
- **BUY:** a rising siren (low to high pitch), played **3 times**.
- **EXIT:** a falling siren (high to low pitch), played **3 times**.
- Each siren lasts about 1.5 s with a short gap between plays, so about 5 s in all.

**When**
- Every BUY and EXIT made by the running decision loop, rider or bot, paper now and real later.
- HOLD and SKIP stay silent.
- Backtests and replays are always silent: the simulator is never given a siren.

**Volume (user, 7 Dec):** plays at the Mac's current volume. The bot doesn't read or change any volume settings, so the siren starts straight away. The sound itself is made at full strength, but if the Mac is muted you won't hear it.

**Never in the way**
- The siren runs in the background: trading never waits for it, and a sound error is only logged.
- A BUY and an EXIT close together play one after the other, never on top of each other.
- Turn it off with `SIREN_ENABLED=false` in `.env` (default `true`).

**How**
- **No sound files:** the two sirens are made in code (a tone sweeping between about 600 Hz and 1,500 Hz) and written once to the system temp folder as WAV files.
- **Playing uses macOS's built-in `afplay`** (checked: it is at `/usr/bin/afplay`), called 3 times in a row.

**Files**
- **New `src/services/siren.ts`:**
  - `buildSirenWav('rising' | 'falling')`, which makes the sound;
  - `SirenPlayer.play('BUY' | 'EXIT')`: a queue, then `afplay` 3 times; errors become a warning.
- **[src/llm/LlmTradeAdvisorService.ts](../src/llm/LlmTradeAdvisorService.ts):**
  - new optional `siren` option;
  - `this.siren?.play('BUY')` right after the BUY row is stored in `storeBuy`;
  - `this.siren?.play('EXIT')` right after the EXIT row is stored in `storeExit`.
  - Nothing else in the flow changes.
- **[src/server.ts](../src/server.ts):**
  - give the live `llmAdvisor` a `SirenPlayer` when `SIREN_ENABLED` is not `false`; the `SimulationService` advisor gets none;
  - new admin route `POST /api/v1/llm/siren/test` with body `{ "kind": "BUY" | "EXIT" }`, to hear it.
- **[src/config.ts](../src/config.ts) and [.env.example](../.env.example):** `SIREN_ENABLED`.

**Tests (plain names)**
- **test/siren.test.ts:**
  - the sound is a valid WAV of about 1.5 s;
  - the BUY siren rises and the EXIT siren falls;
  - a play runs `afplay` exactly 3 times and never touches the volume;
  - if one play fails, the rest still run and the trade carries on;
  - two plays back to back don't overlap;
  - with no `afplay` (not a Mac) it only logs a warning.
- **test/llmAdvisor.test.ts:**
  - a BUY sounds 'BUY' once and an EXIT sounds 'EXIT' once;
  - HOLD and SKIP are silent;
  - an advisor without a siren (as in replays) is silent.

**P&L:** unchanged. It is sound only, and replays never get a siren, so they must still give +₹116,733.

**Limits**
- The Mac must be awake. While the screen is locked it still plays; while the Mac is asleep it doesn't.
- If the bot later moves to a cloud server (for the static IP), the siren would play there, not near you. It would then need a browser-tab or phone alert instead.

## Part B: real orders

## Context

Today both setups are paper only. They decide on live prices and save BUY/HOLD/EXIT rows to the database, but nothing reaches Zerodha:
- `KiteBroker.placeLimitOrder` is never called, and it only buys stocks (exchange `NSE`, product `CNC`).
- Every row is saved with `executed: false`.

The user wants real trades for both the rider and the bot.

**Goal:** the same decisions, timings and rules as now, but each BUY and SELL becomes a real Zerodha order, and P&L uses the real fill prices.

**Paper mode and replays stay exactly as they are,** because they keep using the paper path. A 55-session replay must still give +₹116,733.

**Stop-loss decision (user, 7 Dec):** no separate stop-loss order. Zerodha has no BUY order that carries a stop-loss for NIFTY options:
- cover orders are blocked on F&O;
- bracket orders no longer exist;
- SL-M is discontinued for options.

So the **bot watches the stop itself** and sends a SELL only when the stop is hit. **Each real trade is exactly 1 BUY order and 1 SELL order** (plus price changes to those same orders when they don't fill).

## How it will work (plain flow)

**Real BUY (rider at 10:00, or a bot entry)**
1. Safety checks run first (see Safety). If any fails, the bot stores a SKIP with the reason, and no order is sent.
2. It sends a limit BUY at the ask.
   - Not filled in 10 s: it changes that order's price once to the new ask, if that is within ₹2.
   - Still not filled after another 10 s: it cancels the order and stores a SKIP "buy order not filled".
3. It stores the BUY row at the **real average fill price**, with `executed: true` and the order id in the snapshot. The stops are worked out from the real fill:
   - rider: −18% from the buy;
   - bot: 28 NIFTY points by the option's delta under the buy, about ₹18 (₹10 until 2026-12-30).

**Watching the stop (no order at Zerodha)**
- **Every price tick:** while a real trade is open, the bot listens to that option on Kite's live price stream, reusing [KiteTickerStream](../src/broker/kite/KiteTickerStream.ts) in `full` mode, which carries the bid.
  - On each tick it compares the last price with the bot's own stop price (`stopTriggerPrice`, which already handles the rider hold, the 18% stop and the profit locks).
  - At or under the stop, it sells.
- **Backup:** the existing 15-second check still runs. It is the backstop if the price stream drops.
- **Unchanged rules:**
  - the best price (and so the profit lock) still moves only at the 5-minute reviews, as now;
  - all other exits (VWAP cross, ratchet, chart stop, time stop, reversal, 15:10 rider / 15:15 bot) run at the reviews.

**Selling (stop hit or rule exit)**
- One limit SELL at the bid. If it is not filled in 5 s (`stopRepriceSeconds`), that same order is moved to the new bid, and so on until it fills.
- The EXIT row is stored at the real fill price.
- A second sell can never start while one is in progress.

**If the app, Mac or internet stops**
- **The trade has no stop until the bot is back.** This is the cost of having no stop-loss order.
- Product **MIS** (intraday) means Zerodha's own afternoon square-off (~15:25, ₹50 + GST fee) closes anything left.
- On restart the bot checks the price against the stop straight away.

**Restart (start-up check against Zerodha)**

| Database | Zerodha | What happens |
|---|---|---|
| Open trade | Same position | Restore it. If the price is already under the stop, sell at once. |
| Open trade | Flat | Sold outside the bot, by you or by Zerodha's square-off. Store the EXIT at the sell fill from today's orders, or at the square-off candle if it isn't found. |
| No open trade | A bot-tagged position | Pause real buys and log a warning. The user closes it in Kite. |

## Switches (`.env`)

| Setting | Effect |
|---|---|
| `TRADING_MODE=paper` (now) | Everything paper, as today. |
| `TRADING_MODE=live` + `LIVE_TRADING_ACKNOWLEDGEMENT=I_UNDERSTAND_LIVE_TRADING_RISKS` (existing) | Live mode allowed. |
| `RIDER_LIVE=true` (existing) | Rider trades are real. As today, the rider stays off in live mode without it. |
| `BOT_LIVE=true` (**new**) | Bot trades are real. `false`: bot trades stay paper records. They do not hold the rider back (since 2026-12-30). |
| `LIVE_MAX_LOTS=1` (**new**) | Hard cap on lots per real buy, whatever the strategy settings say. |
| `MAX_ORDER_NOTIONAL_INR` (existing, now 5,000) | Most one real buy may cost. Set it to **25,000** (1 rider lot ≈ ₹19,500). |
| `MAX_DAILY_LOSS_INR=5000` (**new**) | No new real buys once today's real trades (rider + bot) are down this much. Backtest worst day: −₹6,283 (22 Oct, with the rules of 2026-12-30). |
| `DAILY_ORDER_CUTOFF_HOUR=14` (existing) | No real BUY from 14:00. |

Both real: `TRADING_MODE=live`, acknowledgement set, `RIDER_LIVE=true`, `BOT_LIVE=true`.

## Safety checks before every real BUY
All must pass, otherwise a SKIP is stored with the reason.
- **Switches:** live mode is on, and this setup's switch is on.
- **Not paused:** real buys have not been paused through the API.
- **Before the cutoff:** the time is before `DAILY_ORDER_CUTOFF_HOUR`.
- **Size:** lots ≤ `LIVE_MAX_LOTS`, and price × units ≤ `MAX_ORDER_NOTIONAL_INR`.
- **Cash:** Zerodha's available cash (Kite margins) ≥ the cost plus charges.
- **Daily loss:** today's real net is still above −`MAX_DAILY_LOSS_INR`.
- **One trade at a time:** no bot-tagged open position at Zerodha. **To decide before building:** on paper
  the rider now buys beside open trades, its 12:00 trade beside its first and both beside a bot trade
  (2026-12-30). Up to three can be open at once, about ₹52,000.
- **Price stream:** the live price stream is connected, since it is what watches the stop.

Live loop start: the bot checks the Kite login (profile), reads cash and connects the price stream. If the login fails, live mode refuses to start with a clear message.

## Changes (files)

**[src/broker/KiteBroker.ts](../src/broker/KiteBroker.ts)**
- New option-order functions, all limit orders:
  - `placeOptionOrder` (exchange `NFO`, product `MIS`, `LIMIT`, tag `tb-<trade id>`);
  - `modifyOrderPrice`;
  - `cancelOrder`;
  - `orderStatus` (last row of `getOrderHistory`);
  - `todayOrders`;
  - `openOptionPositions` (`getPositions`, NFO MIS, quantity ≠ 0);
  - `availableCash` (`getMargins`).
- Add those Kite calls to the `KiteClient` type.
- The old stock `placeLimitOrder` stays untouched.

**[src/broker/kite/KiteTickerStream.ts](../src/broker/kite/KiteTickerStream.ts)**
- New optional `onTicks` callback in its options. Without it, behaviour is exactly as now.

**New `src/broker/OptionOrderDesk.ts`**
- One small interface: `buy` (limit at the ask, one price change, else cancel), `sell` (limit at the bid, moved to the new bid every 5 s until filled), and `reconcile` (positions and today's orders).
- Two versions:
  - `PaperOrderDesk`: what happens today. No broker calls; prices come from the existing models (ask/bid, `checkStopOrder`).
  - `KiteOrderDesk`: real orders through the KiteBroker functions. It polls order status every 1 s while buying or selling. Every place, price change, cancel, fill and reject is written to the existing `AuditEvent` table (category `live-order`). **No database migration.**

**New `src/broker/StopWatcher.ts`**
- Subscribes to the open real trade's option token and calls back when the last price is at or under `stopTriggerPrice(position, params, now)`.
- Unsubscribes when the trade is closed.

**New `src/risk/liveOrderChecks.ts`**
- The pre-buy safety checks as one plain function, returning `{ allowed, reasons }`.

**[src/llm/LlmTradeAdvisorService.ts](../src/llm/LlmTradeAdvisorService.ts)**
- New options `orderDesk` and `stopWatcher`. Simulations always get the paper desk and no watcher; the live server passes the Kite ones only for setups whose switch is on.
- Each trade remembers `live: true/false` from its BUY.
- `storeBuy`: checks, then real buy, then the row stored at the fill, then the watcher started. A failed buy becomes a SKIP via `storeSkip`.
- `checkStopOrderNow`:
  - live trade: last price (tick or 15-second quote) against `stopTriggerPrice`; when hit, sell through the desk with reason `stop-loss`, or `profit-lock` if a lock had moved the stop;
  - paper trade: today's `checkStopOrder`, unchanged.
- `storeExit`: a live trade sells through the desk and stores the real fill.
- `restoreOpenPosition`: the Zerodha check in the restart table above.
- `paramsFromEnvironment` / `riderSwitch`: unchanged.

**[src/strategy/decisionEngine.ts](../src/strategy/decisionEngine.ts)**
- New SKIP reasons: `live-check-failed` and `order-not-filled`.
- New EXIT reasons:
  - `manual`: the sell-now button;
  - `closed-at-broker`: closed outside the bot.

**[src/strategy/snapshot.ts](../src/strategy/snapshot.ts)**
- Optional `live` block: buy and sell order ids, filled units, fill prices.

**[src/llm/decisionStore.ts](../src/llm/decisionStore.ts)**
- Real rows saved with `executed: true` and an empty blocked reason. Paper rows as now.

**[src/config.ts](../src/config.ts) and [.env.example](../.env.example)**
- `BOT_LIVE`, `LIVE_MAX_LOTS`, `MAX_DAILY_LOSS_INR`.

**[src/server.ts](../src/server.ts)**
- Build the Kite desk and the stop watcher in live mode.
- New admin routes:
  - `GET /api/v1/llm/live`: switches, open real trade, its stop price, price-stream status, today's real P&L, cash;
  - `POST /api/v1/llm/live/pause` and `/resume`: stop or allow new real buys; the open trade is still watched and sold;
  - `POST /api/v1/llm/live/sell-now`: sell the open trade at once.
- `POST /decisions/stop` refuses while a real trade is open, because nothing would watch its stop. It says to use sell-now first.

**Docs**
- New `docs/live-trading.md`: switches, safety checks, daily routine, what happens if things fail.
- Update the switching table in [docs/vwap-rider.md](vwap-rider.md).

**Reused, not rewritten:**
- `stopTriggerPrice`, `riderPremiumStop`, `inRiderMinHold`;
- `stopRepriceSeconds`;
- `estimateOptionsRoundTripCost`;
- `recordDayRow` (for today's real P&L);
- `AuditService`;
- `KiteTickerStream`;
- `runExclusive`, so a tick-triggered sell never runs alongside a review.

## Before the first real day (user, outside the code)
1. **Register a static public IP.** Zerodha accepts API orders only from the public IP registered in the Kite developer console (Profile → IP whitelist; a primary and an optional secondary; changes allowed about once a week).
   - **Your Mac's local addresses will not work:**
     - `localhost` / `0.0.0.0:3000` ([server.ts:637](../src/server.ts#L637)) is only where the bot listens for your own browser;
     - `192.168.1.7` is the Mac's address inside your home Wi-Fi.

     Zerodha never sees either of them. It sees the public IP that your internet provider gives your router.
   - **Home broadband IPs usually change,** or are shared between many customers. If the whitelisted IP changes, Zerodha rejects the orders.
   - **Quotes and the price stream work from any IP.** A wrong IP only shows up when a real order is sent, and a rejected SELL leaves the trade with no exit.
   - **Choose one:**
     - **(a) Recommended:** a small cloud server in Mumbai with a fixed IP. The bot and its database run there all day, which also removes the Mac-asleep and home-internet risk for the bot-watched stop.
     - **(b)** A static IP add-on from your internet provider, keeping the bot on the Mac.
   - Whitelist the exact address the requests go out from. If the machine has IPv6, whitelist that too, or force IPv4.
2. **Keep the machine awake and online all day** (for example with `caffeinate`). With no stop order at Zerodha, this matters more. Put in a fresh `KITE_REQUEST_TOKEN` before 9:15.
3. **Have at least ₹25,000 free in the Zerodha account** (₹32,000 is fine for 1 lot).

## Rollout (suggested)
1. **Week 1:** `TRADING_MODE=live` with both `RIDER_LIVE` and `BOT_LIVE` false. Everything is still paper, but the start-up checks (login, cash, price stream) run against Zerodha.
2. **Then the rider only, 1 lot:** `RIDER_LIVE=true`. Each day, compare the database rows with Kite's order book and contract note.
3. **After 2 weeks with no order problems:** `BOT_LIVE=true`.

## Tests (plain names)
- **test/liveOrders.test.ts** (fake Kite client and fake price stream):
  - a buy fills at the ask;
  - an unfilled buy has its price changed once, then is cancelled, and no trade is open;
  - a tick under the stop sells at the bid;
  - the rider's stop is −18% from the buy, during the hold and after it;
  - the stop follows the profit lock;
  - ticks between reviews do not move the best price;
  - an unfilled sell is moved to the new bid until it fills;
  - two ticks under the stop give only one sell;
  - only 1 BUY and 1 SELL order per trade.
- **test/llmAdvisor.test.ts**:
  - a real rider BUY row has the fill price and `executed: true`;
  - each safety check blocks a buy (cash, size, daily loss, cutoff, paused, stream down);
  - `BOT_LIVE=false` keeps bot trades paper while rider trades are real;
  - restart cases: Zerodha flat → EXIT stored, price under stop → sold at once, unknown position → buys paused;
  - sell-now;
  - stopping the loop with a real trade open is refused.
- **test/KiteBroker.test.ts**: option orders go out as `NFO` / `MIS` / `LIMIT` with the tag.
- **simulation.test.ts / vwapRider.test.ts**: unchanged and must still pass, showing paper is untouched.

## Verification
1. `pnpm typecheck && pnpm lint && pnpm test`.
2. **P&L comparison:**
   - replay the 55 sessions (scratch copy, in-memory DB, `LLM_DECISION_INTERVAL_MINUTES=5 LLM_MIN_HOLD_MINUTES=5`). It must equal the current +₹116,733, 120 trades;
   - a second scratch replay with the live stop rule: sell at the bid as soon as the stop is crossed, without the 5-second wait the paper model has when the price gaps past the limit. It shows the expected live difference.
3. **Live mode with both switches false** for one session: the start-up log shows the login, cash and price-stream checks, and all rows stay paper.
4. **First real rider day.** Kite's order book should show exactly 2 orders: a BUY around 10:00 and the final SELL. The database BUY/EXIT prices must match Kite's fills.
5. **Siren:**
   - `POST /api/v1/llm/siren/test` with `{"kind":"BUY"}`, then `{"kind":"EXIT"}`. You should hear a rising siren 3 times, then a falling siren 3 times, at the Mac's current volume.
   - Next paper session: the siren sounds at the 10:00 rider BUY and at its EXIT, and never on HOLD or SKIP.
