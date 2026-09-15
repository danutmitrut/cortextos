import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageDedup, KEYS, injectMessage } from '../../../src/pty/inject';

describe('MessageDedup', () => {
  it('detects duplicate content', () => {
    const dedup = new MessageDedup();
    expect(dedup.isDuplicate('hello world')).toBe(false);
    expect(dedup.isDuplicate('hello world')).toBe(true);
  });

  it('allows different content', () => {
    const dedup = new MessageDedup();
    expect(dedup.isDuplicate('message 1')).toBe(false);
    expect(dedup.isDuplicate('message 2')).toBe(false);
  });

  it('evicts old entries', () => {
    const dedup = new MessageDedup(3);
    dedup.isDuplicate('msg1');
    dedup.isDuplicate('msg2');
    dedup.isDuplicate('msg3');
    dedup.isDuplicate('msg4'); // evicts msg1
    expect(dedup.isDuplicate('msg1')).toBe(false); // no longer in cache
    expect(dedup.isDuplicate('msg4')).toBe(true); // still in cache
  });
});

describe('KEYS', () => {
  it('has correct escape sequences', () => {
    expect(KEYS.ENTER).toBe('\r');
    expect(KEYS.CTRL_C).toBe('\x03');
    expect(KEYS.DOWN).toBe('\x1b[B');
    expect(KEYS.UP).toBe('\x1b[A');
    expect(KEYS.SPACE).toBe(' ');
  });
});

describe('injectMessage — chunked write + deferred Enter', () => {
  // Two regressions are guarded here.
  //
  // 1) 2026-04-22 storm: worker-process.ts:93 passed an unsafe `this.pty!.write`
  //    callback; when the PTY was torn down during the enterDelay window the
  //    setTimeout fired null.write → uncaught TypeError → daemon crash.
  // 2) 2026-08-31 Windows truncation: a single 1316-char write reached the agent
  //    as its last 308 chars. Writes are now chunked well below any plausible
  //    boundary, which means every chunk is ALSO a deferred callback and needs
  //    the same crash safety as the Enter.
  let warnSpy: ReturnType<typeof vi.spyOn>;

  // Mirrors inject.ts. If those constants change, these must change with them.
  const MAX_CHUNK = 384;
  const CHUNK_DELAY_MS = 15;
  const PASTE_START = '\x1b[200~';
  const PASTE_END = '\x1b[201~';

  /** Wall-clock the implementation needs to emit every write including Enter. */
  const fullWindow = (contentLength: number, enterDelay: number) =>
    (Math.ceil(contentLength / MAX_CHUNK) + 1) * CHUNK_DELAY_MS + enterDelay;

  beforeEach(() => {
    vi.useFakeTimers();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    warnSpy.mockRestore();
  });

  it('swallows throw from the deferred Enter callback without crashing', () => {
    const writes: string[] = [];
    let ptyAlive = true;
    const write = (data: string) => {
      if (!ptyAlive) throw new TypeError("Cannot read properties of null (reading 'write')");
      writes.push(data);
    };

    expect(() => injectMessage(write, 'hello', 300)).not.toThrow();
    expect(writes.length).toBeGreaterThan(0);

    // PTY dies before the remaining chunks and the Enter fire.
    ptyAlive = false;

    expect(() => vi.advanceTimersByTime(fullWindow(5, 300))).not.toThrow();

    const messages = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(messages.some((m) => /deferred Enter failed/.test(m))).toBe(true);
  });

  it('swallows throw from a deferred chunk write without crashing', () => {
    let ptyAlive = true;
    const write = (data: string) => {
      if (!ptyAlive) throw new TypeError("Cannot read properties of null (reading 'write')");
      void data;
    };

    injectMessage(write, 'x'.repeat(1000), 300);
    ptyAlive = false;

    expect(() => vi.advanceTimersByTime(fullWindow(1000, 300))).not.toThrow();
    const messages = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(messages.some((m) => /chunk write failed/.test(m))).toBe(true);
  });

  it('sends Enter after every chunk has gone out', () => {
    const writes: string[] = [];
    const write = (data: string) => { writes.push(data); };

    injectMessage(write, 'hi', 300);

    // The old implementation fired Enter at exactly enterDelay. It must now
    // wait for the chunk window too, or it submits a half-delivered paste.
    vi.advanceTimersByTime(300);
    expect(writes[writes.length - 1]).not.toBe(KEYS.ENTER);

    vi.advanceTimersByTime(fullWindow(2, 300));
    expect(writes[writes.length - 1]).toBe(KEYS.ENTER);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('never writes more than the chunk cap in one call', () => {
    const writes: string[] = [];
    const write = (data: string) => { writes.push(data); };

    const content = 'y'.repeat(2000);
    injectMessage(write, content, 300);
    vi.advanceTimersByTime(fullWindow(content.length, 300));

    for (const w of writes) {
      if (w === PASTE_START || w === PASTE_END || w === KEYS.ENTER) continue;
      expect(w.length).toBeLessThanOrEqual(MAX_CHUNK);
    }
    // A 2000-char block must actually be split, not sent whole.
    expect(writes.filter((w) => w.length > 1).length).toBeGreaterThan(2);
  });

  it('delivers the content byte-exact and in order across chunks', () => {
    const writes: string[] = [];
    const write = (data: string) => { writes.push(data); };

    const content = 'linia unu\n```\ncod\n```\n' + 'z'.repeat(1500) + '\nfinal';
    injectMessage(write, content, 300);
    vi.advanceTimersByTime(fullWindow(content.length, 300));

    expect(writes[0]).toBe(PASTE_START);
    expect(writes[writes.length - 1]).toBe(KEYS.ENTER);
    expect(writes[writes.length - 2]).toBe(PASTE_END);

    const body = writes.slice(1, -2).join('');
    expect(body).toBe(content);
  });

  it('still wraps short content in paste markers', () => {
    const writes: string[] = [];
    const write = (data: string) => { writes.push(data); };

    injectMessage(write, 'da', 300);
    vi.advanceTimersByTime(fullWindow(2, 300));

    expect(writes.slice(0, -1)).toEqual([PASTE_START, 'da', PASTE_END]);
  });
});
