import { describe, expect, it, vi } from 'vitest';
import type { CoreVisionReader } from '@buddi/core';
import { createImageReader } from './vision.js';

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
    const read = createImageReader({ reader: () => reader(fn), timeoutMs: 20, log: () => {} });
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
});
