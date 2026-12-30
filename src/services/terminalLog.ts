import { formatIstWallClock } from '../strategy/clock.js';
import type { OpenPosition } from '../strategy/decisionEngine.js';
import { formatExpiry, formatInr, formatSignedInr } from '../strategy/rationale.js';

/**
 * What the terminal shows at `LOG_LEVEL=info`: one short line per decision, and warnings and
 * errors. Any other log line is left out unless it carries a `terminal` text of its own. At
 * `LOG_LEVEL=debug` the server prints every log line in full instead (server.ts). Each line starts
 * with the time (IST).
 *
 *   10:00 - BUY  - Rider - NIFTY 29 DEC 25700 PE - ₹293.52 - SL ₹240.65 - Updated SL none - P/L none
 *   10:05 - SKIP - No option bought - Blocked by chasing - Score −5 - Would buy NIFTY 29 DEC 25700 PE
 */

/** Why the bot bought nothing. */
export type SkippedBuy = {
  /** The bot's checks that stopped it, by the names stored in the snapshot's `blockedBy`. */
  blockedBy: readonly string[];
  /** Sum of the 8 market signals: above 0 for calls, below 0 for puts; null without a reading. */
  score: number | null;
  /** The option it would have bought; null when the market gave it no side. */
  wouldBuy: string | null;
};

/** One decision for the terminal. null means there is none (yet). */
export type TerminalDecision = {
  action: 'BUY' | 'HOLD' | 'EXIT' | 'SKIP';
  /** Whose trade it is: the VWAP rider's or the bot's own; null on a SKIP. */
  trader: 'Rider' | 'Bot' | null;
  /** The option bought; null on a SKIP. */
  option: string | null;
  /** The buy price, the sell price, or on a HOLD the option's price now. */
  price: number | null;
  /** The stop-loss set at the buy. */
  stopLoss: number | null;
  /** Where the stop-loss has moved up to since the buy. */
  updatedStopLoss: number | null;
  /** Profit or loss after estimated charges. */
  profitInr: number | null;
  /** SKIP only. */
  skipped?: SkippedBuy;
  /** Made while replaying a past day, not live. */
  replay: boolean;
};

const COLORS = { cyan: 36, white: 37, yellow: 33, red: 31, green: 32 } as const;

const WARNING_LEVEL = 40;
const ERROR_LEVEL = 50;

/** "NIFTY 29 DEC 25700 PE", as Zerodha names it; the trading symbol when the strike is unknown. */
export function optionName(
  position: Pick<OpenPosition, 'symbol' | 'index' | 'side' | 'strike' | 'expiry'>,
): string {
  const { symbol, index, side, strike, expiry } = position;
  if (strike === null || expiry === null) {
    return symbol;
  }
  return `${index} ${formatExpiry(expiry).toUpperCase()} ${strike} ${side}`;
}

/**
 * Action - rider or bot - option - price - stop-loss - updated stop-loss - profit or loss. A SKIP
 * has none of those: action - blocked by - score - the option it would have bought.
 */
export function decisionLine(decision: TerminalDecision, useColor: boolean): string {
  const paint = (text: string, color: keyof typeof COLORS) =>
    useColor ? `\u001b[${COLORS[color]}m${text}\u001b[39m` : text;
  const rupees = (value: number | null) => (value === null ? 'none' : formatInr(value));
  const { trader, option, profitInr, skipped } = decision;
  const parts = [paint(decision.action.padEnd(4), 'cyan')];
  if (trader !== null) {
    parts.push(paint(trader.padEnd(5), 'cyan'));
  }
  if (option === null) {
    parts.push(paint('No option bought', 'white'));
    if (skipped) {
      parts.push(
        paint(`Blocked by ${skipped.blockedBy.join(', ') || 'none'}`, 'yellow'),
        `Score ${signed(skipped.score)}`,
        paint(`Would buy ${skipped.wouldBuy ?? 'none'}`, 'white'),
      );
    }
  } else {
    parts.push(
      paint(option, 'white'),
      paint(decision.price === null ? 'no price' : formatInr(decision.price), 'yellow'),
      paint(`SL ${rupees(decision.stopLoss)}`, 'red'),
      paint(`Updated SL ${rupees(decision.updatedStopLoss)}`, 'red'),
      profitInr === null
        ? 'P/L none'
        : paint(`P/L ${formatSignedInr(profitInr)}`, profitInr < 0 ? 'red' : 'green'),
    );
  }
  return `${parts.join(' - ')}${decision.replay ? ' (replay)' : ''}`;
}

/** "+3", "−3" or "0". */
function signed(value: number | null): string {
  if (value === null) {
    return 'none';
  }
  return value > 0 ? `+${value}` : String(value).replace('-', '−');
}

type LogEntry = {
  level?: number;
  /** When it was logged, in milliseconds. */
  time?: number;
  /** A decision's own time, "2026-12-22 10:00:20" (IST): on a replayed day not the time now. */
  at?: string;
  msg?: string;
  err?: { message?: string };
  terminal?: string | TerminalDecision;
};

/** What the terminal shows of one JSON log line; null when it is left out. */
export function terminalLine(json: string, useColor: boolean): string | null {
  let entry: LogEntry;
  try {
    entry = JSON.parse(json) as LogEntry;
  } catch {
    return json.trimEnd();
  }
  const { level = 0, time, at, msg = '', err, terminal } = entry;
  const loggedAt = time === undefined ? '' : formatIstWallClock(new Date(time));
  if (level >= WARNING_LEVEL) {
    const reason = err?.message && err.message !== msg ? ` (${err.message})` : '';
    return withTime(loggedAt, `${level >= ERROR_LEVEL ? 'ERROR' : 'WARNING'}: ${msg}${reason}`);
  }
  if (terminal === undefined) {
    return null;
  }
  return typeof terminal === 'string'
    ? withTime(loggedAt, terminal)
    : withTime(at ?? loggedAt, decisionLine(terminal, useColor));
}

/** "10:00 - text", from "2026-12-22 10:00:20"; just the text when the time is not known. */
function withTime(wallClock: string, text: string): string {
  const time = wallClock.slice(11, 16);
  return time === '' ? text : `${time} - ${text}`;
}

/** The logger's output for the terminal: `terminalLine` of every log line. */
export function terminalStream(
  out: { write: (text: string) => unknown; hasColors?: () => boolean } = process.stdout,
): { write: (json: string) => void } {
  const useColor = out.hasColors?.() ?? false;
  return {
    write: (json) => {
      const text = terminalLine(json, useColor);
      if (text !== null) {
        out.write(`${text}\n`);
      }
    },
  };
}
