/**
 * Describing images for models that cannot see (BD-152,
 * buddi-planning/specs/vision-processor.md "Describing images").
 *
 * The OCR reader (`vision.ts`) says what text a picture holds; a describer
 * says what it shows. Here the describer is the owner's own vision model in
 * Ollama, on this machine. It lives in the gateway because the gateway holds
 * the provider accounts, which a plugin cannot reach. The rules that live
 * here and nowhere else:
 *
 * - **Local only.** A model is used only on an account whose address is
 *   loopback and that holds no device key (`localVisionModels`), and only one
 *   the host said `sees`. The owner's choice is pinned in the setting
 *   `vision.describer`; with none, the first local account's default model
 *   when it sees, else its first model that does. No guessing by size.
 * - **Captions never hold a turn.** A caption is made once per image (sha256,
 *   engine, revision) and kept in `core.image_captions`, so a restart does not
 *   ask again. One request gets one time budget for all its captions; an
 *   image whose caption is not ready by then goes without one, and the caption
 *   lands in the cache for the next turn.
 * - **The breaker.** A describer that failed or ran out of time is not asked
 *   again for a few minutes: notes say "describer unavailable", `look` answers
 *   in one sentence, and nothing falls through to a download.
 * - **One at a time.** `look` questions are queued: one model, one image.
 */
import { getOwnerProfile, languageTag } from '@buddi/core';
import type { ImageCaption } from '@buddi/runtime';
import type { Pool } from 'pg';
import type { LocalVisionModel } from './provider-accounts.js';

/** The setting that pins the describer: `{ accountId, model }`. */
export const DESCRIBER_SETTING = 'vision.describer';
/** One request's time budget for all its captions, counted from when it began reading images. */
export const CAPTION_BUDGET_MS = 10_000;
/** The longest one caption may take before the describer is given up on. */
export const CAPTION_LIMIT_MS = 30_000;
/** The longest one `look` answer may take. */
export const LOOK_LIMIT_MS = 60_000;
/** How long a describer that failed is left alone. */
export const BREAKER_MS = 3 * 60_000;
/** How long the pinned setting and the owner's language are trusted before being read again. */
const SETTINGS_TTL_MS = 30_000;
/** How many captions the memory keeps in front of the database. */
const MEMORY_MAX = 512;

/** One describer: a model that answers about a picture. */
export interface DescriberBackend {
  /** What the model and the owner read: "gemma4:12b". */
  engine: string;
  /** Changes whenever the same image could be described differently. Part of the cache key. */
  revision: string;
  /** One sentence about the picture, in `language`. */
  caption(image: { bytes: Uint8Array; mime: string }, language: string, signal: AbortSignal): Promise<string>;
  /** An answer to `prompt` about the picture. */
  ask(image: { bytes: Uint8Array; mime: string }, prompt: string, language: string, signal: AbortSignal): Promise<string>;
}

/** The address Ollama's own API answers on, from an account's OpenAI-compatible base URL. */
export function ollamaOrigin(baseUrl: string): string {
  const url = new URL(baseUrl);
  return `${url.protocol}//${url.host}`;
}

/** The instruction a caption is made with. */
export function captionPrompt(language: string): string {
  return `Describe this image in one short sentence, written in ${language}. Say what it shows. ` +
    'Do not transcribe its text or numbers.';
}

/** A describer over Ollama's `/api/chat` on this machine. */
export function ollamaDescriber(choice: Pick<LocalVisionModel, 'baseUrl' | 'model'>, languageTagNow: string, fetchImpl: typeof fetch = fetch): DescriberBackend {
  const endpoint = `${ollamaOrigin(choice.baseUrl)}/api/chat`;
  const call = async (bytes: Uint8Array, content: string, maxTokens: number, signal: AbortSignal): Promise<string> => {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: choice.model,
        stream: false,
        think: false,
        options: { temperature: 0, num_predict: maxTokens },
        messages: [{ role: 'user', content, images: [Buffer.from(bytes).toString('base64')] }],
      }),
      signal,
    });
    const body = await response.json().catch(() => null) as { message?: { content?: unknown }; error?: unknown } | null;
    if (!response.ok || !body || typeof body.message?.content !== 'string') {
      throw new Error(typeof body?.error === 'string' ? body.error : `Ollama answered ${response.status}`);
    }
    return body.message.content.trim();
  };
  return {
    engine: choice.model,
    revision: `ollama/${choice.model}/${languageTagNow}`,
    caption: (image, language, signal) => call(image.bytes, captionPrompt(language), 120, signal),
    ask: (image, prompt, language, signal) => call(image.bytes, `${prompt}\nAnswer in ${language}.`, 400, signal),
  };
}

export interface ImageDescriberOptions {
  /** Where captions are kept; without one, only in memory. */
  pool?: Pick<Pool, 'query'>;
  /** The models that may describe, as the provider accounts say now. */
  models: () => LocalVisionModel[];
  /** Builds the describer for a choice; Ollama's by default. Tests hand one in. */
  backend?: (choice: LocalVisionModel, languageTag: string) => DescriberBackend;
  now?: () => number;
  log?: (line: string) => void;
  captionBudgetMs?: number;
  captionLimitMs?: number;
  lookLimitMs?: number;
  breakerMs?: number;
}

/** The pinned choice, as kept. */
interface Pinned { accountId?: string; model?: string }

/** The process's describer: the choice, the captions, the breaker and the queue. */
export class ImageDescriber {
  readonly #opts: ImageDescriberOptions;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #memory = new Map<string, string>();
  readonly #inFlight = new Map<string, Promise<string | null>>();
  /** engine -> until when it is left alone. */
  readonly #resting = new Map<string, number>();
  #queue: Promise<unknown> = Promise.resolve();
  #pinned: { value: Pinned | null; at: number } | null = null;
  #language: { tag: string; at: number } | null = null;

  constructor(opts: ImageDescriberOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    this.#log = opts.log ?? ((line) => console.error(line));
  }

  /** Forget the pinned setting so the next use reads it again (after the owner changed it). */
  settingChanged(): void {
    this.#pinned = null;
  }

  async #readPinned(): Promise<Pinned | null> {
    if (this.#pinned && this.#now() - this.#pinned.at < SETTINGS_TTL_MS) return this.#pinned.value;
    let value: Pinned | null = null;
    if (this.#opts.pool) {
      const { rows } = await this.#opts.pool.query(`select value from core.web_settings where key = $1`, [DESCRIBER_SETTING])
        .catch(() => ({ rows: [] as Array<{ value: unknown }> }));
      const raw = rows[0]?.value as Pinned | null | undefined;
      if (raw && typeof raw === 'object') value = { ...(typeof raw.accountId === 'string' ? { accountId: raw.accountId } : {}), ...(typeof raw.model === 'string' ? { model: raw.model } : {}) };
    }
    this.#pinned = { value, at: this.#now() };
    return value;
  }

  /** The owner's language as a tag ("en" when he said none). */
  async #languageTag(): Promise<string> {
    if (this.#language && this.#now() - this.#language.at < SETTINGS_TTL_MS) return this.#language.tag;
    let tag = 'en';
    if (this.#opts.pool) {
      try { tag = languageTag((await getOwnerProfile(this.#opts.pool as Pool)).language) ?? 'en'; } catch { /* English, then */ }
    }
    this.#language = { tag, at: this.#now() };
    return tag;
  }

  /** The model to describe with: the pinned one when it is still local and sees, else the default. */
  async choice(): Promise<LocalVisionModel | null> {
    const models = this.#opts.models();
    if (models.length === 0) return null;
    const pinned = await this.#readPinned();
    if (pinned?.model) {
      const match = models.find((m) => m.model === pinned.model && (!pinned.accountId || m.accountId === pinned.accountId));
      if (match) return match;
    }
    return models.find((m) => m.isDefault) ?? models[0]!;
  }

  async #backend(): Promise<{ backend: DescriberBackend; language: string } | null> {
    const choice = await this.choice();
    if (!choice) return null;
    const tag = await this.#languageTag();
    const backend = (this.#opts.backend ?? ollamaDescriber)(choice, tag);
    return { backend, language: languageName(tag) };
  }

  #isResting(engine: string): boolean {
    const until = this.#resting.get(engine);
    if (until === undefined) return false;
    if (this.#now() < until) return true;
    this.#resting.delete(engine);
    return false;
  }

  #trip(engine: string, why: string): void {
    this.#resting.set(engine, this.#now() + (this.#opts.breakerMs ?? BREAKER_MS));
    this.#log(`[vision] the describer ${engine} ${why}; not asked again for ${Math.round((this.#opts.breakerMs ?? BREAKER_MS) / 60_000)} min`);
  }

  /** The describer in use now, or null when there is none or it is resting after a failure. */
  async available(): Promise<string | null> {
    const choice = await this.choice().catch(() => null);
    if (!choice) return null;
    return this.#isResting(choice.model) ? null : choice.model;
  }

  /**
   * The caption of one image, waiting at most until `deadline` (ms since the
   * epoch). Undefined when there is no describer or the caption is not ready
   * in time (it is still made, and kept for the next turn); `unavailable` when
   * the describer is resting or just failed.
   */
  async caption(sha256: string, image: { bytes: Uint8Array; mime: string }, deadline: number): Promise<ImageCaption | undefined> {
    const picked = await this.#backend().catch(() => null);
    if (!picked) return undefined;
    const { backend, language } = picked;
    const key = `${sha256}:${backend.engine}:${backend.revision}`;
    const kept = await this.#kept(key, sha256, backend);
    if (kept !== undefined) return { text: kept, engine: backend.engine };
    if (this.#isResting(backend.engine)) return { unavailable: true, engine: backend.engine };
    let making = this.#inFlight.get(key);
    if (!making) {
      making = this.#make(key, sha256, backend, image, language);
      this.#inFlight.set(key, making);
      void making.finally(() => this.#inFlight.delete(key));
    }
    // Clamped: a timer past 2^31 ms fires at once.
    const left = Math.min(deadline - this.#now(), 2_147_483_647);
    let timer: NodeJS.Timeout | undefined;
    const answer = left <= 0
      ? 'late' as const
      : await Promise.race([making, new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), left); })]);
    if (timer) clearTimeout(timer);
    if (answer === 'late') return undefined;
    if (answer === null) return { unavailable: true, engine: backend.engine };
    return { text: answer, engine: backend.engine };
  }

  async #kept(key: string, sha256: string, backend: DescriberBackend): Promise<string | undefined> {
    const memory = this.#memory.get(key);
    if (memory !== undefined) {
      this.#memory.delete(key);
      this.#memory.set(key, memory);
      return memory;
    }
    if (!this.#opts.pool) return undefined;
    const { rows } = await this.#opts.pool.query(
      `select caption from core.image_captions where sha256 = $1 and engine = $2 and revision = $3`,
      [sha256, backend.engine, backend.revision],
    ).catch(() => ({ rows: [] as Array<{ caption: string }> }));
    const caption = rows[0]?.caption;
    if (typeof caption !== 'string') return undefined;
    this.#remember(key, caption);
    return caption;
  }

  #remember(key: string, caption: string): void {
    this.#memory.set(key, caption);
    while (this.#memory.size > MEMORY_MAX) this.#memory.delete(this.#memory.keys().next().value!);
  }

  /** Make and keep one caption. Null on a failure or time-out, which trips the breaker and is never kept. */
  async #make(key: string, sha256: string, backend: DescriberBackend, image: { bytes: Uint8Array; mime: string }, language: string): Promise<string | null> {
    const limit = this.#opts.captionLimitMs ?? CAPTION_LIMIT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      const text = (await backend.caption(image, language, controller.signal)).trim();
      if (text === '') return null;
      this.#remember(key, text);
      await this.#opts.pool?.query(
        `insert into core.image_captions (sha256, engine, revision, caption) values ($1, $2, $3, $4)
         on conflict (sha256, engine, revision) do update set caption = excluded.caption, created_at = now()`,
        [sha256, backend.engine, backend.revision, text],
      ).catch((err: unknown) => this.#log(`[vision] keeping a caption failed: ${err instanceof Error ? err.message : String(err)}`));
      return text;
    } catch (err) {
      this.#trip(backend.engine, controller.signal.aborted
        ? `took longer than ${Math.round(limit / 1000)} s`
        : `failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Answer one question about one image, after the questions before it.
   * `prompt` already carries the question, the read text and the instruction
   * to quote figures from it. Unavailable when there is no describer, it is
   * resting, or it fails now.
   */
  async ask(image: { bytes: Uint8Array; mime: string }, prompt: string): Promise<{ text: string; engine: string } | { unavailable: string }> {
    const run = this.#queue.then(() => this.#askNow(image, prompt));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #askNow(image: { bytes: Uint8Array; mime: string }, prompt: string): Promise<{ text: string; engine: string } | { unavailable: string }> {
    const picked = await this.#backend().catch(() => null);
    if (!picked) return { unavailable: 'no describer' };
    const { backend, language } = picked;
    if (this.#isResting(backend.engine)) return { unavailable: backend.engine };
    const limit = this.#opts.lookLimitMs ?? LOOK_LIMIT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      return { text: await backend.ask(image, prompt, language, controller.signal), engine: backend.engine };
    } catch (err) {
      this.#trip(backend.engine, controller.signal.aborted
        ? `took longer than ${Math.round(limit / 1000)} s`
        : `failed: ${err instanceof Error ? err.message : String(err)}`);
      return { unavailable: backend.engine };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** "French" for "fr"; the tag itself when the runtime has no name for it. */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}
