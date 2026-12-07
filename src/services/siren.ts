import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { SessionLogger } from '../broker/kite/KiteTickerStream.js';

/**
 * Loud siren on every BUY and EXIT of the live decision loop: a rising siren for a BUY, a falling
 * one for an EXIT, each played `SIREN_PLAYS` times on the Mac's speaker (macOS `afplay`) at the
 * Mac's current volume. It runs in the background: trading never waits for it and a sound error
 * is only logged. Replays are never given a siren, so they stay silent.
 */

export type SirenKind = 'BUY' | 'EXIT';

/** Rising: low to high pitch (BUY). Falling: high to low (EXIT). */
export type SirenSweep = 'rising' | 'falling';

/** How many times each siren plays. */
export const SIREN_PLAYS = 3;

const SAMPLE_RATE = 22_050;
const SIREN_SECONDS = 1.5;
const LOW_HZ = 600;
const HIGH_HZ = 1_500;
/** Pause between two plays of the same siren. */
const GAP_MS = 250;
/** Short fade at each end so the sound starts and stops without a click. */
const FADE_SAMPLES = 220;
/** A play that has not finished in this time is stopped. */
const PLAY_TIMEOUT_MS = 10_000;

export function sirenSweepFor(kind: SirenKind): SirenSweep {
  return kind === 'BUY' ? 'rising' : 'falling';
}

/**
 * A 1.5-second siren as a mono 16-bit WAV file: a tone sweeping between 600 Hz and 1,500 Hz,
 * slightly clipped so it sounds harsher and louder than a plain tone.
 */
export function buildSirenWav(sweep: SirenSweep): Buffer {
  const samples = Math.round(SAMPLE_RATE * SIREN_SECONDS);
  const dataBytes = samples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // plain PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);

  let phase = 0;
  for (let index = 0; index < samples; index += 1) {
    const progress = index / (samples - 1);
    const share = sweep === 'rising' ? progress : 1 - progress;
    const hz = LOW_HZ + (HIGH_HZ - LOW_HZ) * share;
    phase += (2 * Math.PI * hz) / SAMPLE_RATE;
    const fade = Math.min(1, index / FADE_SAMPLES, (samples - 1 - index) / FADE_SAMPLES);
    const clipped = Math.max(-1, Math.min(1, Math.sin(phase) * 2));
    wav.writeInt16LE(Math.round(clipped * 0.95 * fade * 32_767), 44 + index * 2);
  }
  return wav;
}

/** Runs a command and resolves when it ends; rejects when it fails or cannot start. */
export type SirenCommandRunner = (command: string, args: readonly string[]) => Promise<void>;

const runCommand: SirenCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: PLAY_TIMEOUT_MS }, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });

export type SirenPlayerOptions = {
  logger: Pick<SessionLogger, 'warn'>;
  /** Plays a sound file; defaults to running macOS `afplay`. */
  run?: SirenCommandRunner;
  /** Folder the two siren WAV files are written to; defaults to the system temp folder. */
  folder?: string;
  /** Waits between plays; tests pass one that does not wait. */
  pause?: (ms: number) => Promise<void>;
};

export class SirenPlayer {
  private readonly logger: Pick<SessionLogger, 'warn'>;
  private readonly run: SirenCommandRunner;
  private readonly folder: string;
  private readonly pause: (ms: number) => Promise<void>;
  /** Sirens play one after another, never on top of each other. */
  private queue: Promise<unknown> = Promise.resolve();
  private files: Promise<Record<SirenSweep, string>> | null = null;

  public constructor(options: SirenPlayerOptions) {
    this.logger = options.logger;
    this.run = options.run ?? runCommand;
    this.folder = options.folder ?? os.tmpdir();
    this.pause =
      options.pause ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  /**
   * Queues the siren for a BUY or an EXIT and resolves with how many of its plays were heard.
   * It never rejects, so callers can leave it running in the background.
   */
  public play(kind: SirenKind): Promise<number> {
    const played = this.queue.then(() => this.playNow(kind));
    this.queue = played;
    return played;
  }

  private async playNow(kind: SirenKind): Promise<number> {
    let file: string;
    try {
      file = (await this.soundFiles())[sirenSweepFor(kind)];
    } catch (error: unknown) {
      this.files = null;
      this.logger.warn({ err: error, kind }, 'Siren sound could not be prepared; nothing played.');
      return 0;
    }
    let played = 0;
    for (let round = 1; round <= SIREN_PLAYS; round += 1) {
      if (round > 1) {
        await this.pause(GAP_MS);
      }
      try {
        await this.run('afplay', [file]);
        played += 1;
      } catch (error: unknown) {
        const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
        this.logger.warn(
          { err: error, kind, round },
          missing
            ? 'Siren not played: afplay was not found (it is part of macOS).'
            : 'Siren play failed.',
        );
        if (missing) {
          break;
        }
      }
    }
    return played;
  }

  /** Writes the two siren WAV files once and reuses them. */
  private soundFiles(): Promise<Record<SirenSweep, string>> {
    this.files ??= (async () => {
      const rising = path.join(this.folder, 'trading-bot-siren-rising.wav');
      const falling = path.join(this.folder, 'trading-bot-siren-falling.wav');
      await writeFile(rising, buildSirenWav('rising'));
      await writeFile(falling, buildSirenWav('falling'));
      return { rising, falling };
    })();
    return this.files;
  }
}
