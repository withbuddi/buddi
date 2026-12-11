import { describe, expect, it, vi } from 'vitest';
import type { CoreVisionReader } from '@buddi/core';
import { createImageReader, readerCardDecided } from './vision.js';
import type { ImageDescriber } from './describer.js';

const image = { artifactId: 'a1', mime: 'image/png', filename: 'r.png', data: Buffer.from('png bytes').toString('base64') };
const who = { conversationId: 'c1', agentId: 'finance' };

function reader(read: CoreVisionReader['read'], revision = 'r1'): CoreVisionReader {
  return { kind: 'vision-test.ocr', plugin: 'vision-test', engine: 'TestOCR', revision, read };
}

describe('the gateway image reader', () => {
  it('answers null at once when no reader is registered', async () => {
    const read = createImageReader({ reader: () => undefined });
    await expect(read(image, who)).resolves.toBeNull();
  });

  it('reads once per image, engine and revision, and hands the reader the bytes and who asked', async () => {
    const fn = vi.fn(async () => ({ text: 'TOTAL 13.30' }));
    let current = reader(fn);
    const read = createImageReader({ reader: () => current });
    await expect(read(image, who)).resolves.toEqual({ text: 'TOTAL 13.30', engine: 'TestOCR' });
    await expect(read({ ...image, artifactId: 'same-bytes-other-id' }, who)).resolves.toEqual({ text: 'TOTAL 13.30', engine: 'TestOCR' });
    expect(fn).toHaveBeenCalledTimes(1);
    const [bytes, facts] = fn.mock.calls[0] as unknown as [{ bytes: Uint8Array; mime: string; filename: string }, unknown];
    expect(Buffer.from(bytes.bytes).toString()).toBe('png bytes');
    expect(bytes).toMatchObject({ mime: 'image/png', filename: 'r.png' });
    expect(facts).toEqual(who);
    // A new revision reads again.
    current = reader(fn, 'r2');
    await read(image, who);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('never keeps a failure, a refusal, a pending card or a time-out', async () => {
    const answers: Array<() => Promise<any>> = [
      async () => { throw new Error('boom'); },
      async () => ({ refused: 'not a format I take' }),
      async () => ({ pending: 'waiting for the owner' }),
      () => new Promise(() => {}),
      async () => ({ text: 'finally' }),
    ];
    const fn = vi.fn(() => answers.shift()!());
    const read = createImageReader({ reader: () => reader(fn), timeoutMs: 20, breakerMs: 0, log: () => {} });
    await expect(read(image, who)).resolves.toBeNull();
    await expect(read(image, who)).resolves.toBeNull();
    await expect(read(image, who)).resolves.toEqual({ pending: 'waiting for the owner', engine: 'TestOCR' });
    await expect(read(image, who)).resolves.toBeNull();
    expect(read.cacheSize()).toBe(0);
    await expect(read(image, who)).resolves.toEqual({ text: 'finally', engine: 'TestOCR' });
    expect(fn).toHaveBeenCalledTimes(5);
    expect(read.cacheSize()).toBe(1);
  });

  it('remembers an image waiting on the owner\'s yes, and after it reads again until the reader answers', async () => {
    const answers: Array<{ pending: string } | { text: string }> = [
      { pending: 'asked to download' },
      { pending: 'downloading' },
      { pending: 'downloading' },
      { text: 'GALLONS: 5.251' },
    ];
    const fn = vi.fn(async () => answers.shift()!);
    const read = createImageReader({ reader: () => reader(fn), log: () => {} });
    expect(read.waitingIn('c1')).toBe(false);
    await expect(read.whenReady('c1', { pollMs: 1 })).resolves.toBe(false);
    await read(image, who);
    expect(read.waitingIn('c1')).toBe(true);
    await expect(read.whenReady('c1', { pollMs: 1 })).resolves.toBe(true);
    expect(read.waitingIn('c1')).toBe(false);
    // The run that follows reads from the cache.
    await expect(read(image, who)).resolves.toEqual({ text: 'GALLONS: 5.251', engine: 'TestOCR' });
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('stops waiting when the reader refuses or the time runs out', async () => {
    const once = reader(vi.fn().mockResolvedValueOnce({ pending: 'asked' }).mockResolvedValue({ refused: 'download failed' }));
    const refusing = createImageReader({ reader: () => once, log: () => {} });
    await refusing(image, who);
    await expect(refusing.whenReady('c1', { pollMs: 1 })).resolves.toBe(false);
    const slow = createImageReader({ reader: () => reader(async () => ({ pending: 'downloading' })), log: () => {} });
    await slow(image, who);
    await expect(slow.whenReady('c1', { pollMs: 1, limitMs: 10 })).resolves.toBe(false);
  });

  it('follows a reader that switches engines, and labels a read by the engine that did it', async () => {
    let ready = false;
    const switching: CoreVisionReader = {
      kind: 'vision-test.ocr',
      plugin: 'vision-test',
      get engine() { return ready ? 'PP-OCRv6' : 'Apple Vision'; },
      get revision() { return ready ? 'p1' : 'a1'; },
      // The read finds out the model has arrived, switches, and reads with it.
      read: vi.fn(async () => {
        ready = true;
        return { text: 'TOTAL 19.52' };
      }),
    };
    const read = createImageReader({ reader: () => switching });
    await expect(read(image, who)).resolves.toEqual({ text: 'TOTAL 19.52', engine: 'PP-OCRv6' });
    // Kept under the engine it switched to, so the next turn does not read again.
    await expect(read(image, who)).resolves.toEqual({ text: 'TOTAL 19.52', engine: 'PP-OCRv6' });
    expect(switching.read).toHaveBeenCalledTimes(1);

    const fallback = reader(vi.fn(async () => ({ text: 'HEIC TOTAL', engine: 'Apple Vision' })));
    const other = createImageReader({ reader: () => fallback });
    await expect(other(image, who)).resolves.toEqual({ text: 'HEIC TOTAL', engine: 'Apple Vision' });
    await expect(other(image, who)).resolves.toEqual({ text: 'HEIC TOTAL', engine: 'Apple Vision' });
  });
  it('keeps a ready caption when the reader times out, turns the image down or throws', async () => {
    const describer = { caption: async () => ({ text: 'A receipt on a table.', engine: 'gemma4:12b' }) } as unknown as ImageDescriber;
    const answers: Array<() => Promise<any>> = [
      () => new Promise(() => {}),
      async () => ({ refused: 'not a format I take' }),
      async () => { throw new Error('boom'); },
    ];
    const read = createImageReader({ reader: () => reader(() => answers.shift()!()), describer: () => describer, timeoutMs: 20, breakerMs: 0, log: () => {} });
    const caption = { text: 'A receipt on a table.', engine: 'gemma4:12b' };
    await expect(read(image, who)).resolves.toEqual({ described: caption, unread: 'the text reader (TestOCR) did not answer in time' });
    await expect(read(image, who)).resolves.toEqual({ described: caption, unread: 'the text reader (TestOCR) did not read it' });
    await expect(read(image, who)).resolves.toEqual({ described: caption, unread: 'the text reader (TestOCR) failed' });
  });

  it('one request has one budget for its reads, and a reader that failed is left alone for a while', async () => {
    let now = 1_000_000;
    const fn = vi.fn(async () => { throw new Error('boom'); });
    const read = createImageReader({ reader: () => reader(fn), now: () => now, breakerMs: 60_000, log: () => {} });
    await expect(read(image, who)).resolves.toBeNull();
    // Resting: not asked again.
    await expect(read({ ...image, data: Buffer.from('other').toString('base64') }, who)).resolves.toBeNull();
    expect(fn).toHaveBeenCalledTimes(1);
    now += 60_001;
    // A request whose budget is spent reads nothing more.
    const slow = vi.fn(async () => ({ text: 'late' }));
    const budgeted = createImageReader({ reader: () => reader(slow), now: () => now, readBudgetMs: 1_000, log: () => {} });
    await expect(budgeted(image, { ...who, startedAt: now - 1_001 })).resolves.toBeNull();
    expect(slow).not.toHaveBeenCalled();
    await expect(budgeted(image, { ...who, startedAt: now })).resolves.toEqual({ text: 'late', engine: 'TestOCR' });
  });

  it('keeps read text in the database, so another process does not read the same image again', async () => {
    const rows = new Map<string, { text: string; readBy: string }>();
    const pool = {
      query: vi.fn(async (sql: string, params: string[]) => {
        if (sql.includes('insert into core.image_texts')) { rows.set(params.slice(0, 3).join(':'), { text: params[3]!, readBy: params[4]! }); return { rows: [] }; }
        if (sql.includes('from core.image_texts')) { const row = rows.get(params.join(':')); return { rows: row ? [row] : [] }; }
        return { rows: [] };
      }),
    };
    const fn = vi.fn(async () => ({ text: 'TOTAL 13.30', engine: 'Apple Vision' }));
    const first = createImageReader({ reader: () => reader(fn), pool: () => pool as never });
    await expect(first(image, who)).resolves.toEqual({ text: 'TOTAL 13.30', engine: 'Apple Vision' });
    const second = createImageReader({ reader: () => reader(fn), pool: () => pool as never });
    await expect(second(image, who)).resolves.toEqual({ text: 'TOTAL 13.30', engine: 'Apple Vision' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('waits only on the download cards pending when the reader asked, and forgets the image on a no', async () => {
    const pool = { query: vi.fn(async (sql: string) => ({ rows: sql.includes('core.actions') ? [{ id: 'card-1' }] : [] })) };
    const read = createImageReader({ reader: () => reader(async () => ({ pending: 'asked to download' })), pool: () => pool as never, log: () => {} });
    await read(image, who);
    expect(read.waitingIn('c1')).toBe(true);
    expect(read.waitingIn('c1', 'card-1')).toBe(true);
    expect(read.waitingIn('c1', 'another-card')).toBe(false);
    // Another download card in the conversation, approved: resumed as any card, the image still waits.
    expect(readerCardDecided(read, { tool: 'runtimes.download', conversationId: 'c1' }, { actionId: 'another-card', state: 'succeeded' })).toBe('resume');
    expect(read.waitingIn('c1')).toBe(true);
    // Another tool's card: the same.
    expect(readerCardDecided(read, { tool: 'web.fetch', conversationId: 'c1' }, { actionId: 'card-1', state: 'succeeded' })).toBe('resume');
    // The reader's own card, approved: wait for the reader.
    expect(readerCardDecided(read, { tool: 'runtimes.download', conversationId: 'c1' }, { actionId: 'card-1', state: 'succeeded' })).toBe('wait');
    // Rejected: resumed as any card, and nothing waits any more.
    expect(readerCardDecided(read, { tool: 'runtimes.download', conversationId: 'c1' }, { actionId: 'card-1', state: 'rejected' })).toBe('resume');
    expect(read.waitingIn('c1')).toBe(false);
    await expect(read.whenReady('c1', { pollMs: 1 })).resolves.toBe(false);
  });
});
