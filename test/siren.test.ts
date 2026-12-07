import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  buildSirenWav,
  SIREN_PLAYS,
  SirenPlayer,
  sirenSweepFor,
  type SirenCommandRunner,
} from '../src/services/siren.js';

/** Pitch at the start or end of a siren: zero crossings in its first or last 0.2 s. */
function crossings(wav: Buffer, part: 'start' | 'end'): number {
  const sampleRate = wav.readUInt32LE(24);
  const samples = (wav.length - 44) / 2;
  const window = Math.round(sampleRate * 0.2);
  const from = part === 'start' ? 0 : samples - window;
  let count = 0;
  let previous = wav.readInt16LE(44 + from * 2);
  for (let index = from + 1; index < from + window; index += 1) {
    const value = wav.readInt16LE(44 + index * 2);
    if ((previous < 0 && value >= 0) || (previous >= 0 && value < 0)) {
      count += 1;
    }
    previous = value;
  }
  return count;
}

async function player(run: SirenCommandRunner) {
  const logger = { warn: vi.fn() };
  const folder = await mkdtemp(path.join(os.tmpdir(), 'siren-test-'));
  return { siren: new SirenPlayer({ logger, run, folder, pause: async () => {} }), logger };
}

describe('siren sound', () => {
  it('is a valid WAV of about 1.5 seconds', () => {
    const wav = buildSirenWav('rising');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt16LE(34)).toBe(16); // 16-bit
    const seconds = (wav.length - 44) / 2 / wav.readUInt32LE(24);
    expect(seconds).toBeCloseTo(1.5, 2);
  });

  it('rises for a BUY and falls for an EXIT', () => {
    expect(sirenSweepFor('BUY')).toBe('rising');
    expect(sirenSweepFor('EXIT')).toBe('falling');
    const rising = buildSirenWav('rising');
    const falling = buildSirenWav('falling');
    expect(crossings(rising, 'end')).toBeGreaterThan(crossings(rising, 'start') * 2);
    expect(crossings(falling, 'start')).toBeGreaterThan(crossings(falling, 'end') * 2);
  });

  it('is loud: the sound reaches near full strength', () => {
    const wav = buildSirenWav('falling');
    let peak = 0;
    for (let offset = 44; offset < wav.length; offset += 2) {
      peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
    }
    expect(peak).toBeGreaterThan(30_000);
  });
});

describe('SirenPlayer', () => {
  it('plays the BUY siren 3 times with afplay, and nothing else (no volume change)', async () => {
    const run = vi.fn<SirenCommandRunner>().mockResolvedValue(undefined);
    const { siren } = await player(run);

    expect(await siren.play('BUY')).toBe(SIREN_PLAYS);

    expect(SIREN_PLAYS).toBe(3);
    expect(run).toHaveBeenCalledTimes(3);
    for (const [command, args] of run.mock.calls) {
      expect(command).toBe('afplay');
      expect(args[0]).toMatch(/trading-bot-siren-rising\.wav$/);
    }
    const file = await readFile(run.mock.calls[0]![1][0]!);
    expect(file.equals(buildSirenWav('rising'))).toBe(true);
  });

  it('plays the falling siren for an EXIT', async () => {
    const run = vi.fn<SirenCommandRunner>().mockResolvedValue(undefined);
    const { siren } = await player(run);
    await siren.play('EXIT');
    expect(run.mock.calls.map((call) => call[1][0])).toEqual([
      expect.stringMatching(/falling\.wav$/),
      expect.stringMatching(/falling\.wav$/),
      expect.stringMatching(/falling\.wav$/),
    ]);
  });

  it('keeps playing after one failed play and never throws', async () => {
    const run = vi
      .fn<SirenCommandRunner>()
      .mockRejectedValueOnce(new Error('audio busy'))
      .mockResolvedValue(undefined);
    const { siren, logger } = await player(run);
    await expect(siren.play('BUY')).resolves.toBe(2);
    expect(run).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('plays a BUY and an EXIT one after the other, never on top of each other', async () => {
    const order: string[] = [];
    let playing = 0;
    const run = vi.fn<SirenCommandRunner>(async (_command, args) => {
      playing += 1;
      expect(playing).toBe(1);
      order.push(String(args[0]).includes('rising') ? 'BUY' : 'EXIT');
      await new Promise((resolve) => setTimeout(resolve, 1));
      playing -= 1;
    });
    const { siren } = await player(run);
    await Promise.all([siren.play('BUY'), siren.play('EXIT')]);
    expect(order).toEqual(['BUY', 'BUY', 'BUY', 'EXIT', 'EXIT', 'EXIT']);
  });

  it('without afplay (not a Mac) only logs a warning', async () => {
    const missing = Object.assign(new Error('spawn afplay ENOENT'), { code: 'ENOENT' });
    const run = vi.fn<SirenCommandRunner>().mockRejectedValue(missing);
    const { siren, logger } = await player(run);
    await expect(siren.play('EXIT')).resolves.toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'EXIT' }),
      expect.stringContaining('afplay was not found'),
    );
  });
});
