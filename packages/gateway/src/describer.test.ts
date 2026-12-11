/**
 * The describer (BD-152): the choice, the one budget per request, the
 * breaker, Ollama down, and the caption riding above the OCR text.
 */
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { CoreVisionDescriber, CoreVisionReader } from '@buddi/core';
import { imageSourceLine, lookSettingUp } from '@buddi/runtime';
import { ImageDescriber, ollamaDescriber, parseDescriberSetting, pickDescriber, thisMachine, type DescriberBackend } from './describer.js';
import { telegramImagesLine } from './telegram/main.js';
import type { LocalVisionModel } from './provider-accounts.js';
import { createDescribeImage, createImageReader } from './vision.js';

const local: LocalVisionModel = { accountId: 'ollama-local', label: 'Ollama Local', baseUrl: 'http://localhost:11434/v1', model: 'gemma4:12b', isDefault: true };
const png = { bytes: Buffer.from('png bytes'), mime: 'image/png' };

function backend(caption: DescriberBackend['caption'], ask?: DescriberBackend['ask']): (choice: LocalVisionModel, tag: string) => DescriberBackend {
  return (choice, tag) => ({ engine: choice.model, revision: `test/${choice.model}/${tag}`, caption, ask: ask ?? (async () => 'answer') });
}

describe('the describer — which model', () => {
  it('has none without a local seeing model', async () => {
    const d = new ImageDescriber({ models: () => [], backend: backend(async () => 'x'), log: () => {} });
    await expect(d.available()).resolves.toBeNull();
    await expect(d.caption('sha', png, Date.now() + 1000)).resolves.toBeUndefined();
  });

  it('takes the pinned model when it is still local and sees, else the default', async () => {
    const e4b = { ...local, model: 'gemma4:e4b', isDefault: false };
    const pool = { query: vi.fn(async () => ({ rows: [{ value: { accountId: 'ollama-local', model: 'gemma4:e4b' } }] })) };
    const pinned = new ImageDescriber({ pool: pool as never, models: () => [local, e4b], log: () => {} });
    await expect(pinned.available()).resolves.toBe('gemma4:e4b');
    const stale = new ImageDescriber({ pool: { query: async () => ({ rows: [{ value: { model: 'gone' } }] }) } as never, models: () => [e4b, local], log: () => {} });
    await expect(stale.available()).resolves.toBe('gemma4:12b');
  });
});

describe('the describer — captions never hold a turn', () => {
  it('one budget for the request: a caption not ready by then goes without, and is there next turn', async () => {
    let finish!: (text: string) => void;
    const caption = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const d = new ImageDescriber({ models: () => [local], backend: backend(caption), log: () => {} });
    const started = Date.now();
    await expect(d.caption('sha-1', png, started + 30)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    // A budget already spent does not wait at all.
    await expect(d.caption('sha-1', png, started - 1)).resolves.toBeUndefined();
    finish('A receipt on a table.');
    await vi.waitFor(async () => expect(await d.caption('sha-1', png, Date.now())).toEqual({ text: 'A receipt on a table.', engine: 'gemma4:12b' }));
    expect(caption).toHaveBeenCalledTimes(1);
  });

  it('the reader shares the budget across the images of one request', async () => {
    const caption = vi.fn(() => new Promise<string>(() => {}));
    const d = new ImageDescriber({ models: () => [local], backend: backend(caption), log: () => {} });
    const ocr: CoreVisionReader = { kind: 't.ocr', plugin: 't', engine: 'TestOCR', revision: 'r', read: async () => ({ text: 'TOTAL' }) };
    const read = createImageReader({ reader: () => ocr, describer: () => d, captionBudgetMs: 60 });
    const startedAt = Date.now();
    const ctx = { conversationId: 'c', agentId: 'a', startedAt };
    const one = await read({ artifactId: 'a1', mime: 'image/png', data: Buffer.from('one').toString('base64') }, ctx);
    const two = await read({ artifactId: 'a2', mime: 'image/png', data: Buffer.from('two').toString('base64') }, ctx);
    expect(one).toEqual({ text: 'TOTAL', engine: 'TestOCR' });
    expect(two).toEqual({ text: 'TOTAL', engine: 'TestOCR' });
    // Two images, one budget: not 60 ms each.
    expect(Date.now() - startedAt).toBeLessThan(110);
  });

  it('a caption ready in time rides with the text', async () => {
    const d = new ImageDescriber({ models: () => [local], backend: backend(async () => 'Two people in an alley.'), log: () => {} });
    const ocr: CoreVisionReader = { kind: 't.ocr', plugin: 't', engine: 'TestOCR', revision: 'r', read: async () => ({ text: '' }) };
    const read = createImageReader({ reader: () => ocr, describer: () => d });
    await expect(read({ artifactId: 'a1', mime: 'image/png', data: 'AAAA' }, { conversationId: 'c', agentId: 'a', startedAt: Date.now() }))
      .resolves.toEqual({ text: '', engine: 'TestOCR', caption: { text: 'Two people in an alley.', engine: 'gemma4:12b' } });
  });
});

describe('the describer — the breaker', () => {
  it('a failure is not kept, says unavailable, and the describer is left alone for a while', async () => {
    let now = 1_000_000;
    let fail = true;
    const caption = vi.fn(async () => { if (fail) throw new Error('connection refused'); return 'A bicycle.'; });
    const ask = vi.fn(async () => 'yes');
    const d = new ImageDescriber({ models: () => [local], backend: backend(caption, ask), now: () => now, breakerMs: 60_000, log: () => {} });
    await expect(d.caption('sha', png, Number.MAX_SAFE_INTEGER)).resolves.toEqual({ unavailable: true, engine: 'gemma4:12b' });
    fail = false;
    // Resting: not asked, for captions or for look.
    await expect(d.caption('sha', png, Number.MAX_SAFE_INTEGER)).resolves.toEqual({ unavailable: true, engine: 'gemma4:12b' });
    await expect(d.available()).resolves.toBeNull();
    await expect(d.ask(png, 'q')).resolves.toEqual({ unavailable: 'gemma4:12b' });
    expect(caption).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
    now += 60_001;
    await expect(d.available()).resolves.toBe('gemma4:12b');
    await expect(d.caption('sha', png, Number.MAX_SAFE_INTEGER)).resolves.toEqual({ text: 'A bicycle.', engine: 'gemma4:12b' });
  });

  it('a caption past its own limit trips it too', async () => {
    const d = new ImageDescriber({
      models: () => [local], captionLimitMs: 20, log: () => {},
      backend: backend((_image, _language, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))),
    });
    await expect(d.caption('sha', png, Number.MAX_SAFE_INTEGER)).resolves.toEqual({ unavailable: true, engine: 'gemma4:12b' });
    await expect(d.available()).resolves.toBeNull();
  });

  it('with Ollama down: no description, and look answers that it cannot look', async () => {
    // A port nothing listens on.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const down = { ...local, baseUrl: `http://127.0.0.1:${port}/v1` };
    const d = new ImageDescriber({ models: () => [down], log: () => {} });
    await expect(d.caption('sha', png, Number.MAX_SAFE_INTEGER)).resolves.toEqual({ unavailable: true, engine: 'gemma4:12b' });
    const look = createDescribeImage(() => d);
    await expect(look.available({ conversationId: 'c', agentId: 'a' })).resolves.toBeNull();
    await expect(look.ask({ artifactId: 'x', mime: 'image/png', data: 'AAAA' }, 'what?', '', { conversationId: 'c', agentId: 'a' }))
      .resolves.toMatchObject({ unavailable: expect.any(String) });
  });
});

describe('captions — one at a time, within the budget', () => {
  it('makes captions one after another, each limit counted from its turn, and skips those past the budget', async () => {
    let running = 0;
    let most = 0;
    const caption = vi.fn(async () => {
      running++; most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
      return 'A picture.';
    });
    // Each caption takes 30 ms of a 40 ms limit: counted from dispatch, none times out waiting in the queue.
    const d = new ImageDescriber({ models: () => [local], backend: backend(caption), captionLimitMs: 40, log: () => {} });
    const far = Date.now() + 10_000;
    const captions = await Promise.all(['s1', 's2', 's3'].map((sha) => d.caption(sha, png, far)));
    expect(captions).toEqual(Array(3).fill({ text: 'A picture.', engine: 'gemma4:12b' }));
    expect(most).toBe(1);
    await expect(d.available()).resolves.toBe('gemma4:12b');
    // A request whose budget runs out while it waits in the queue: the rest are not asked at all.
    caption.mockClear();
    const soon = Date.now() + 40;
    const late = await Promise.all(['t1', 't2', 't3', 't4'].map((sha) => d.caption(sha, png, soon)));
    expect(late.filter((c) => c === undefined).length).toBeGreaterThanOrEqual(2);
    await vi.waitFor(() => expect(running).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(caption.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('look — one at a time', () => {
  it('queues questions so the describer answers one image at a time', async () => {
    let running = 0;
    let most = 0;
    const ask = vi.fn(async () => {
      running++; most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return 'ok';
    });
    const d = new ImageDescriber({ models: () => [local], backend: backend(async () => 'c', ask), log: () => {} });
    await Promise.all([d.ask(png, 'one'), d.ask(png, 'two'), d.ask(png, 'three')]);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(most).toBe(1);
  });
});

describe('the Ollama describer', () => {
  it('asks /api/chat on the account\'s machine with the image, no thinking, in the owner\'s language', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ message: { content: ' Une rue. ' } }), { status: 200 }));
    const b = ollamaDescriber(local, 'fr', fetchImpl as unknown as typeof fetch);
    await expect(b.caption(png, 'French', new AbortController().signal)).resolves.toBe('Une rue.');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('http://localhost:11434/api/chat');
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ model: 'gemma4:12b', stream: false, think: false });
    expect(body.messages[0].content).toContain('written in French');
    expect(body.messages[0].images).toEqual([Buffer.from('png bytes').toString('base64')]);
    expect(b.revision).toBe('ollama/gemma4:12b/fr');
    // The image goes to this address only: a redirect is an error, not followed.
    expect(init!.redirect).toBe('error');
  });

  it('does not follow a redirect off the machine', async () => {
    let elsewhere = 0;
    const target = createServer((_req, res) => { elsewhere++; res.end(JSON.stringify({ message: { content: 'seen' } })); });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const redirecting = createServer((_req, res) => { res.statusCode = 307; res.setHeader('location', `http://127.0.0.1:${(target.address() as { port: number }).port}/api/chat`); res.end(); });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    try {
      const b = ollamaDescriber({ ...local, baseUrl: `http://127.0.0.1:${(redirecting.address() as { port: number }).port}/v1` }, 'en');
      await expect(b.caption(png, 'English', new AbortController().signal)).rejects.toThrow();
      expect(elsewhere).toBe(0);
    } finally {
      await new Promise<void>((resolve) => redirecting.close(() => resolve()));
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});

describe('BD-157 — which describer, in order', () => {
  const gb = 1024 ** 3;
  const qwen: CoreVisionDescriber = {
    kind: 'vision.describe', plugin: 'vision', engine: 'Qwen3.5-2B', revision: 'q1',
    caption: async () => ({ text: 'A street.' }), ask: async () => ({ text: 'Yes.' }),
  };
  const e4b = { ...local, model: 'gemma4:e4b', isDefault: false };

  it('automatic: a local Ollama vision model, then the plugin describer, then none', () => {
    expect(pickDescriber({ mode: 'auto' }, [e4b, local], qwen, 16 * gb)).toEqual({ via: 'ollama', model: local });
    expect(pickDescriber({ mode: 'auto' }, [e4b], qwen, 16 * gb)).toEqual({ via: 'ollama', model: e4b });
    expect(pickDescriber({ mode: 'auto' }, [], qwen, 16 * gb)).toEqual({ via: 'plugin', describer: qwen });
    expect(pickDescriber({ mode: 'auto' }, [], undefined, 16 * gb)).toBeNull();
  });

  it('automatic leaves the plugin describer out below 8 GB of memory; pinned, it is used anyway', () => {
    expect(pickDescriber({ mode: 'auto' }, [], qwen, 7 * gb)).toBeNull();
    expect(pickDescriber({ mode: 'plugin' }, [], qwen, 7 * gb)).toEqual({ via: 'plugin', describer: qwen });
  });

  it('the pinned setting goes first: the plugin even with Ollama there, one Ollama model, or off', () => {
    expect(pickDescriber({ mode: 'plugin' }, [local], qwen, 16 * gb)).toEqual({ via: 'plugin', describer: qwen });
    expect(pickDescriber({ mode: 'ollama', model: 'gemma4:e4b' }, [local, e4b], qwen, 16 * gb)).toEqual({ via: 'ollama', model: e4b });
    expect(pickDescriber({ mode: 'off' }, [local], qwen, 16 * gb)).toBeNull();
  });

  it('a pinned choice that is gone falls back to automatic', () => {
    expect(pickDescriber({ mode: 'ollama', model: 'gone' }, [local], qwen, 16 * gb)).toEqual({ via: 'ollama', model: local });
    expect(pickDescriber({ mode: 'plugin' }, [local], undefined, 16 * gb)).toEqual({ via: 'ollama', model: local });
  });

  it('reads the setting as kept, BD-152\'s { accountId, model } as a pinned Ollama model', () => {
    expect(parseDescriberSetting(null)).toEqual({ mode: 'auto' });
    expect(parseDescriberSetting({ accountId: 'a', model: 'gemma4:12b' })).toEqual({ mode: 'ollama', accountId: 'a', model: 'gemma4:12b' });
    expect(parseDescriberSetting({ mode: 'plugin' })).toEqual({ mode: 'plugin' });
    expect(parseDescriberSetting({ mode: 'off' })).toEqual({ mode: 'off' });
    expect(parseDescriberSetting({ mode: 'ollama' })).toEqual({ mode: 'auto' });
  });

  it('the pinned plugin describer answers through ImageDescriber, with where it runs and the card bound to who asked', async () => {
    const seen: unknown[] = [];
    const plugin: CoreVisionDescriber = { ...qwen, caption: async (_i, facts) => { seen.push({ conversationId: facts.conversationId, language: facts.language }); return { text: 'A street.' }; } };
    const pool = { query: vi.fn(async (sql: string) => (sql.includes('web_settings') ? { rows: [{ value: { mode: 'plugin' } }] } : { rows: [] })) };
    const d = new ImageDescriber({ pool: pool as never, models: () => [local], plugin: () => plugin, memoryBytes: () => 16 * gb, log: () => {} });
    await expect(d.caption('sha', png, Date.now() + 1000, { conversationId: 'conv-1', agentId: 'a' }))
      .resolves.toEqual({ text: 'A street.', engine: 'Qwen3.5-2B', where: `on ${thisMachine()}` });
    expect(seen).toEqual([{ conversationId: 'conv-1', language: 'English' }]);
    await expect(d.inUse()).resolves.toEqual({ engine: 'Qwen3.5-2B', where: `on ${thisMachine()}`, via: 'plugin' });
  });

  it('while its download card waits: no caption, no breaker, and look says it is being set up', async () => {
    const plugin: CoreVisionDescriber = { ...qwen, caption: async () => ({ pending: 'Asked the owner.' }), ask: async () => ({ pending: 'Asked the owner.' }) };
    const d = new ImageDescriber({ models: () => [], plugin: () => plugin, memoryBytes: () => 16 * gb, log: () => {} });
    await expect(d.caption('sha', png, Date.now() + 1000)).resolves.toBeUndefined();
    await expect(d.available()).resolves.toBe('Qwen3.5-2B');
    await expect(d.ask(png, 'what?')).resolves.toEqual({ pending: 'Asked the owner.', engine: 'Qwen3.5-2B' });
    expect(lookSettingUp('Qwen3.5-2B')).toContain('being set up');
  });

  it('a caption even with no text reader installed', async () => {
    const d = new ImageDescriber({ models: () => [local], backend: backend(async () => 'A cyclist on a crossing.'), log: () => {} });
    const read = createImageReader({ reader: () => undefined, describer: () => d });
    await expect(read({ artifactId: 'a1', mime: 'image/jpeg', data: 'AAAA' }, { conversationId: 'c', agentId: 'a', startedAt: Date.now() }))
      .resolves.toEqual({ described: { text: 'A cyclist on a crossing.', engine: 'gemma4:12b' } });
    // Neither a reader nor a describer: nothing changes.
    await expect(createImageReader({ reader: () => undefined, describer: () => undefined })({ artifactId: 'a1', mime: 'image/jpeg', data: 'AAAA' }, { conversationId: 'c', agentId: 'a' }))
      .resolves.toBeNull();
  });
});

describe('BD-157 — the label', () => {
  it('says who described, where, and who read, the same on the web and on Telegram', () => {
    expect(imageSourceLine({ reader: 'PaddleOCR PP-OCRv6', describer: 'gemma4:12b', where: 'Ollama, on this Mac' }))
      .toBe('described by gemma4:12b (Ollama, on this Mac) · text by PaddleOCR PP-OCRv6');
    expect(imageSourceLine({ reader: null, describer: 'Qwen3.5-2B', where: 'on this Mac' })).toBe('described by Qwen3.5-2B (on this Mac)');
    expect(imageSourceLine({ reader: 'PaddleOCR PP-OCRv6' })).toBe('text by PaddleOCR PP-OCRv6');
    expect(telegramImagesLine({ reader: 'PaddleOCR PP-OCRv6', describer: 'gemma4:12b', describerWhere: 'Ollama, on this Mac' }))
      .toBe('Photo described by gemma4:12b (Ollama, on this Mac) · text by PaddleOCR PP-OCRv6');
    expect(telegramImagesLine({ reader: 'Paddle_OCR', describer: null, describerWhere: null })).toBe('Photo read as text by Paddle OCR');
    expect(telegramImagesLine({ reader: null, describer: null, describerWhere: null })).toBeUndefined();
    expect(ollamaDescriber(local, 'en').where).toBe(`Ollama, on ${thisMachine()}`);
    expect(thisMachine('darwin')).toBe('this Mac');
    expect(thisMachine('linux')).toBe('this computer');
  });
});
