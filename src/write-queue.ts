import { type DpsPrimitive, isEchoExpired, type RecentWrite, shouldIgnoreEcho } from './echo.js';
import { errorMessage } from './tuya-errors.js';

// Short coalesce window for discrete switches (light, fan on/off, direction):
// feels instant while still batching simultaneous HomeKit scene writes into one
// Tuya packet.
export const SWITCH_WRITE_DEBOUNCE_MS = 50;
// Slightly longer debounce for speed changes (slider drags, rapid Speed Up/Down
// taps) so multi-step adjustments produce a single command and a single beep.
export const SPEED_WRITE_DEBOUNCE_MS = 200;

export type TuyaSetOptions =
  | { dps: number; set: DpsPrimitive }
  | { multiple: true; data: Record<string, DpsPrimitive> };

export interface WritableDevice {
  set(options: TuyaSetOptions): Promise<unknown>;
}

export interface WriteQueueLogger {
  debug(message: string, ...parameters: unknown[]): void;
  warn(message: string, ...parameters: unknown[]): void;
}

export interface WriteQueueOptions {
  /** Prefix for every log line (the accessory name). */
  name: string;
  /** Returns true only when the underlying Tuya socket is open and ready for writes. */
  isConnected: () => boolean;
  now?: () => number;
}

interface TrackedWrite extends RecentWrite {
  gen: number;
}

/**
 * Coalesces, batches and queues DPS writes for one Tuya device:
 * - Multiple DPS changes within the debounce window are sent in a single
 *   `multiple: true` packet (1 round-trip, 1 beep, no tuyapi queue contention).
 * - Writes issued while disconnected are queued and flushed in one batch on
 *   reconnect without triggering tuyapi's internal auto-connect.
 * - Failed writes only re-queue entries that have not been superseded by a
 *   newer write.
 * - Echo suppression covers pending, queued and recently sent writes so
 *   in-flight status packets cannot cause HomeKit tiles to flicker.
 */
export class DpsWriteQueue {
  private readonly pending = new Map<number, DpsPrimitive>();
  private readonly queued = new Map<number, DpsPrimitive>();
  private readonly recent = new Map<number, TrackedWrite>();
  private readonly prefix: string;
  private readonly now: () => number;
  private flushTimer?: NodeJS.Timeout;
  private flushAt?: number;
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly device: WritableDevice,
    private readonly log: WriteQueueLogger,
    private readonly options: WriteQueueOptions,
  ) {
    this.prefix = `${options.name}:`;
    this.now = options.now ?? Date.now;
  }

  schedule(dps: number, value: DpsPrimitive, debounceMs = SWITCH_WRITE_DEBOUNCE_MS) {
    if (this.disposed) {
      return;
    }
    this.pending.set(dps, value);
    // A fresher write supersedes any older queued value for the same DPS.
    this.queued.delete(dps);

    const targetAt = this.now() + debounceMs;
    if (!this.flushTimer || this.flushAt === undefined || targetAt > this.flushAt) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
      }
      this.flushAt = targetAt;
      this.flushTimer = setTimeout(() => this.flushPending(), debounceMs);
    }
  }

  /** Drops any unsent pending or queued write for `dps` (e.g. pending speed write when turning the fan off). */
  cancel(dps: number) {
    this.pending.delete(dps);
    this.queued.delete(dps);
    if (this.pending.size === 0 && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
      this.flushAt = undefined;
    }
  }

  flushQueued() {
    if (this.disposed || this.queued.size === 0 || !this.options.isConnected()) {
      return;
    }
    const entries = [...this.queued.entries()];
    this.queued.clear();
    this.log.debug(this.prefix, `flushing ${entries.length} queued write(s)`);
    this.sendBatch(entries);
  }

  hasPendingOrQueued(dps: number): boolean {
    return this.pending.has(dps) || this.queued.has(dps);
  }

  shouldIgnoreEcho(dps: number, incoming: DpsPrimitive): boolean {
    if (this.pending.has(dps)) {
      return this.pending.get(dps) !== incoming;
    }
    if (this.queued.has(dps)) {
      return this.queued.get(dps) !== incoming;
    }
    const now = this.now();
    const recent = this.recent.get(dps);
    if (recent && isEchoExpired(recent, now)) {
      this.recent.delete(dps);
      return false;
    }
    return shouldIgnoreEcho(recent, incoming, now);
  }

  dispose() {
    this.disposed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushAt = undefined;
    this.pending.clear();
    this.queued.clear();
    this.recent.clear();
  }

  private flushPending() {
    this.flushTimer = undefined;
    this.flushAt = undefined;
    if (this.disposed || this.pending.size === 0) {
      return;
    }
    const entries = [...this.pending.entries()];
    this.pending.clear();
    if (!this.options.isConnected()) {
      // Don't let tuyapi auto-connect outside our backoff. Keep the latest
      // desired value per DPS and flush it once 'connected' fires.
      for (const [dps, value] of entries) {
        this.queued.set(dps, value);
      }
      this.log.debug(this.prefix, `queued ${this.formatBatch(entries)} until reconnect`);
      return;
    }
    this.sendBatch(entries);
  }

  private sendBatch(entries: readonly [number, DpsPrimitive][]) {
    const now = this.now();
    const gen = ++this.generation;
    for (const [dps, value] of entries) {
      this.recent.set(dps, { value, at: now, gen });
    }
    const label = this.formatBatch(entries);
    this.log.debug(this.prefix, `sendCommand(${label})`);

    const request: TuyaSetOptions = entries.length === 1
      ? { dps: entries[0][0], set: entries[0][1] }
      : {
        multiple: true,
        data: Object.fromEntries(entries.map(([dps, value]) => [String(dps), value])),
      };

    const handleFailure = (err: unknown) => {
      if (this.disposed) {
        return;
      }
      // The socket dropped between the connection check and the write. Re-queue
      // only entries that have not been superseded by a newer write.
      if (!this.options.isConnected()) {
        for (const [dps, value] of entries) {
          if (!this.pending.has(dps) && !this.queued.has(dps) && this.recent.get(dps)?.gen === gen) {
            this.queued.set(dps, value);
          }
        }
      }
      this.log.warn(this.prefix, `set ${label} failed -> ${errorMessage(err)}`);
    };

    try {
      void this.device.set(request).catch(handleFailure);
    } catch (err) {
      handleFailure(err);
    }
  }

  private formatBatch(entries: readonly [number, DpsPrimitive][]): string {
    return entries.map(([dps, value]) => `${dps}=${value}`).join(', ');
  }
}
