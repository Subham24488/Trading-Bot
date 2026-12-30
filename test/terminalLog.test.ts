import { describe, expect, it, vi } from 'vitest';

import {
  decisionLine,
  optionName,
  terminalLine,
  terminalStream,
  type TerminalDecision,
} from '../src/services/terminalLog.js';

const hold: TerminalDecision = {
  action: 'HOLD',
  trader: 'Rider',
  option: 'NIFTY 29 DEC 25700 PE',
  price: 348.3,
  stopLoss: 240.65,
  updatedStopLoss: 326.388,
  profitInr: 3453.45,
  replay: false,
};
const skip: TerminalDecision = {
  action: 'SKIP',
  trader: null,
  option: null,
  price: null,
  stopLoss: null,
  updatedStopLoss: null,
  profitInr: null,
  replay: false,
};

const color = (code: number, text: string) => `\u001b[${code}m${text}\u001b[39m`;
const CYAN = 36;
const WHITE = 37;
const YELLOW = 33;
const RED = 31;
const GREEN = 32;

/** One line as the logger writes it. */
const logged = (entry: Record<string, unknown>) => `${JSON.stringify({ level: 30, ...entry })}\n`;

describe('decisionLine', () => {
  it('shows action, rider or bot, option, price, stop-loss, updated stop-loss and profit, in that order', () => {
    expect(decisionLine(hold, false)).toBe(
      'HOLD - Rider - NIFTY 29 DEC 25700 PE - ₹348.30 - SL ₹240.65 - Updated SL ₹326.39 - P/L +₹3,453.45',
    );
    expect(decisionLine({ ...hold, trader: 'Bot' }, false)).toContain(
      'HOLD - Bot   - NIFTY 29 DEC 25700 PE - ',
    );
  });

  it('shows none for what a new buy does not have yet', () => {
    const buy: TerminalDecision = {
      ...hold,
      action: 'BUY',
      price: 293.52,
      updatedStopLoss: null,
      profitInr: null,
    };
    expect(decisionLine(buy, false)).toBe(
      'BUY  - Rider - NIFTY 29 DEC 25700 PE - ₹293.52 - SL ₹240.65 - Updated SL none - P/L none',
    );
  });

  it('says on a skip what blocked the buy, the score and the option it would have bought', () => {
    const skipped = {
      blockedBy: ['cooldown', 'chasing'],
      score: -5,
      wouldBuy: 'NIFTY 29 DEC 25700 PE',
    };
    expect(decisionLine({ ...skip, skipped }, false)).toBe(
      'SKIP - No option bought - Blocked by cooldown, chasing - Score −5 - Would buy NIFTY 29 DEC 25700 PE',
    );
    expect(decisionLine({ ...skip, skipped: { ...skipped, score: 3 } }, false)).toContain(
      ' - Score +3 - ',
    );
    expect(decisionLine({ ...skip, skipped }, true)).toBe(
      [
        color(CYAN, 'SKIP'),
        color(WHITE, 'No option bought'),
        color(YELLOW, 'Blocked by cooldown, chasing'),
        'Score −5',
        color(WHITE, 'Would buy NIFTY 29 DEC 25700 PE'),
      ].join(' - '),
    );
  });

  it('says none on a skip where there is no score or no side to buy', () => {
    const skipped = { blockedBy: ['data-missing'], score: null, wouldBuy: null };
    expect(decisionLine({ ...skip, skipped }, false)).toBe(
      'SKIP - No option bought - Blocked by data-missing - Score none - Would buy none',
    );
    expect(decisionLine({ ...skip, skipped: { ...skipped, score: 0 } }, false)).toContain(
      ' - Score 0 - ',
    );
  });

  it('marks a decision of a replayed day', () => {
    expect(decisionLine({ ...skip, replay: true }, false)).toBe('SKIP - No option bought (replay)');
  });

  it('colours the action and rider or bot cyan, the option white, the price yellow and both stop-losses red', () => {
    expect(decisionLine(hold, true)).toBe(
      [
        color(CYAN, 'HOLD'),
        color(CYAN, 'Rider'),
        color(WHITE, 'NIFTY 29 DEC 25700 PE'),
        color(YELLOW, '₹348.30'),
        color(RED, 'SL ₹240.65'),
        color(RED, 'Updated SL ₹326.39'),
        color(GREEN, 'P/L +₹3,453.45'),
      ].join(' - '),
    );
    expect(decisionLine({ ...hold, profitInr: -770.32 }, true)).toContain(
      color(RED, 'P/L −₹770.32'),
    );
  });
});

describe('optionName', () => {
  const option = {
    symbol: 'NIFTY26DEC25700PE',
    index: 'NIFTY',
    side: 'PE',
    strike: 25_700,
    expiry: '2026-12-29',
  } as const;

  it('names the option as Zerodha does, or by its symbol when the strike is unknown', () => {
    expect(optionName(option)).toBe('NIFTY 29 DEC 25700 PE');
    expect(optionName({ ...option, strike: null })).toBe('NIFTY26DEC25700PE');
  });
});

describe('terminalLine', () => {
  it('shows decisions and lines with a text for the terminal, and leaves out other info', () => {
    expect(terminalLine(logged({ msg: 'Stored', terminal: skip }), false)).toBe(
      'SKIP - No option bought',
    );
    expect(terminalLine(logged({ msg: 'Swagger', terminal: 'Server ready' }), false)).toBe(
      'Server ready',
    );
    expect(terminalLine(logged({ msg: 'incoming request' }), false)).toBeNull();
  });

  it('always shows warnings and errors, with their reason', () => {
    const err = { message: 'Too many requests' };
    expect(terminalLine(logged({ level: 40, msg: 'Kite quotes failed.', err }), false)).toBe(
      'WARNING: Kite quotes failed. (Too many requests)',
    );
    expect(terminalLine(logged({ level: 50, msg: 'Too many requests', err }), false)).toBe(
      'ERROR: Too many requests',
    );
    expect(terminalLine(logged({ level: 60, msg: 'Unable to start.' }), false)).toBe(
      'ERROR: Unable to start.',
    );
  });

  it('starts with the time in India: a decision’s own time, otherwise when it was logged', () => {
    const time = Date.parse('2026-12-30T09:07:30+05:30');
    const decided = { time, at: '2026-12-22 10:00:20', terminal: skip };
    expect(terminalLine(logged(decided), false)).toBe('10:00 - SKIP - No option bought');
    expect(terminalLine(logged({ time, terminal: 'Server ready' }), false)).toBe(
      '09:07 - Server ready',
    );
    expect(terminalLine(logged({ time, level: 40, msg: 'Kite quotes failed.' }), false)).toBe(
      '09:07 - WARNING: Kite quotes failed.',
    );
  });

  it('shows a line it cannot read as it is', () => {
    expect(terminalLine('not json\n', false)).toBe('not json');
  });
});

describe('terminalStream', () => {
  it('uses colours only when the terminal has them', () => {
    const write = vi.fn();
    terminalStream({ write }).write(logged({ terminal: skip }));
    terminalStream({ write, hasColors: () => true }).write(logged({ terminal: skip }));
    terminalStream({ write }).write(logged({ msg: 'request completed' }));
    expect(write.mock.calls).toEqual([
      ['SKIP - No option bought\n'],
      [`${color(CYAN, 'SKIP')} - ${color(WHITE, 'No option bought')}\n`],
    ]);
  });
});
