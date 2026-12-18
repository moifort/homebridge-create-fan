import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ECHO_SUPPRESS_MS } from '../dist/echo.js';
import {
  DpsWriteQueue,
  SPEED_WRITE_DEBOUNCE_MS,
  SWITCH_WRITE_DEBOUNCE_MS,
  type TuyaSetOptions,
  type WritableDevice,
} from '../dist/write-queue.js';

interface RecordedCall {
  options: TuyaSetOptions;
  resolve: () => void;
  reject: (err: unknown) => void;
}

const createLogger = () => {
  const lines: { level: string; message: string }[] = [];
  const record = (level: string) => (...args: unknown[]) => {
    lines.push({ level, message: args.map(String).join(' ') });
  };
  return { lines, logger: { debug: record('debug'), warn: record('warn') } };
};

const setup = (options: { connected?: boolean; deferSet?: boolean } = {}) => {
  let connected = options.connected ?? true;
  let now = 1_000;
  const calls: RecordedCall[] = [];
  const device: WritableDevice = {
    set(setOptions: TuyaSetOptions) {
      return new Promise<void>((resolve, reject) => {
        const entry: RecordedCall = { options: setOptions, resolve, reject };
        calls.push(entry);
        if (!options.deferSet) {
          resolve();
        }
      });
    },
  };
  const { lines, logger } = createLogger();
  const queue = new DpsWriteQueue(device, logger, {
    name: 'Fan',
    isConnected: () => connected,
    now: () => now,
  });
  const advance = (ms: number) => {
    now += ms;
    mock.timers.tick(ms);
  };
  return {
    queue,
    calls,
    lines,
    advance,
    setConnected: (next: boolean) => {
      connected = next;
    },
  };
};

describe('DpsWriteQueue', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it('sends a single DPS write after the short switch debounce', () => {
    const { queue, calls, advance } = setup();
    queue.schedule(20, true);
    assert.equal(calls.length, 0);

    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { dps: 20, set: true });
    queue.dispose();
  });

  it('batches multiple DPS changes into one multiple:true packet', () => {
    const { queue, calls, advance } = setup();
    queue.schedule(60, true, SPEED_WRITE_DEBOUNCE_MS);
    queue.schedule(62, 1, SPEED_WRITE_DEBOUNCE_MS);
    queue.schedule(20, false, SWITCH_WRITE_DEBOUNCE_MS);

    // Shorter switch debounce must not flush the longer speed batch early.
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 0);

    advance(SPEED_WRITE_DEBOUNCE_MS - SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, {
      multiple: true,
      data: { '20': false, '60': true, '62': 1 },
    });
    queue.dispose();
  });

  it('coalesces rapid speed steps into a single write with the final value', () => {
    const { queue, calls, advance } = setup();
    queue.schedule(62, 2, SPEED_WRITE_DEBOUNCE_MS);
    advance(100);
    queue.schedule(62, 3, SPEED_WRITE_DEBOUNCE_MS);
    advance(100);
    queue.schedule(62, 4, SPEED_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 0);

    advance(SPEED_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { dps: 62, set: 4 });
    queue.dispose();
  });

  it('cancels a pending DPS write cleanly', () => {
    const { queue, calls, advance } = setup();
    queue.schedule(62, 2, SPEED_WRITE_DEBOUNCE_MS);
    queue.cancel(62);
    queue.schedule(60, false, SWITCH_WRITE_DEBOUNCE_MS);

    advance(SPEED_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { dps: 60, set: false });
    queue.dispose();
  });

  it('suppresses contradicting echoes while pending, queued, and recently sent', () => {
    const { queue, advance, setConnected } = setup({ connected: false });
    queue.schedule(20, true);
    // While pending in debounce window
    assert.equal(queue.shouldIgnoreEcho(20, false), true);
    assert.equal(queue.shouldIgnoreEcho(20, true), false);

    // Moves to queued while disconnected
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(queue.hasPendingOrQueued(20), true);
    assert.equal(queue.shouldIgnoreEcho(20, false), true);
    assert.equal(queue.shouldIgnoreEcho(20, true), false);

    // Flushed on reconnect -> moves to recent
    setConnected(true);
    queue.flushQueued();
    assert.equal(queue.hasPendingOrQueued(20), false);
    assert.equal(queue.shouldIgnoreEcho(20, false), true);
    assert.equal(queue.shouldIgnoreEcho(20, true), false);

    // After echo window expires -> accepted again
    advance(ECHO_SUPPRESS_MS + 1);
    assert.equal(queue.shouldIgnoreEcho(20, false), false);
    queue.dispose();
  });

  it('queues offline writes and flushes them in a single batch on reconnect', () => {
    const { queue, calls, advance, setConnected } = setup({ connected: false });
    queue.schedule(60, true);
    queue.schedule(20, true);
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 0);

    setConnected(true);
    queue.flushQueued();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { multiple: true, data: { '20': true, '60': true } });
    queue.dispose();
  });

  it('re-queues failed writes on disconnect without overwriting newer values', async () => {
    const { queue, calls, advance, setConnected } = setup({ deferSet: true });
    queue.schedule(62, 2);
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);

    // Socket drops and the user already picks a newer speed before the old set() rejects.
    setConnected(false);
    queue.schedule(62, 5);
    advance(SWITCH_WRITE_DEBOUNCE_MS);

    calls[0].reject(new Error('socket closed'));
    await new Promise(resolve => setImmediate(resolve));

    setConnected(true);
    queue.flushQueued();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].options, { dps: 62, set: 5 });
    queue.dispose();
  });

  it('re-queues failed writes when no newer value superseded them', async () => {
    const { queue, calls, advance, setConnected } = setup({ deferSet: true });
    queue.schedule(20, true);
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);

    setConnected(false);
    calls[0].reject(new Error('socket closed'));
    await new Promise(resolve => setImmediate(resolve));

    setConnected(true);
    queue.flushQueued();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].options, { dps: 20, set: true });
    queue.dispose();
  });

  it('dispose() stops timers and ignores late rejections', async () => {
    const { queue, calls, lines, advance, setConnected } = setup({ deferSet: true });
    queue.schedule(20, true);
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    queue.schedule(60, true);

    queue.dispose();
    advance(SWITCH_WRITE_DEBOUNCE_MS);
    assert.equal(calls.length, 1);

    setConnected(false);
    calls[0].reject(new Error('closed on shutdown'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lines.filter(line => line.level === 'warn').length, 0);
  });
});
