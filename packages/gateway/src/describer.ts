/**
 * Describing images for models that cannot see (BD-152,
 * buddi-planning/specs/vision-processor.md "Describing images").
 *
 * The OCR reader (`vision.ts`) says what text a picture holds; a describer
 * says what it shows. Two kinds: the owner's own vision model in Ollama, on
 * this machine (here, because the gateway holds the provider accounts, which
 * a plugin cannot reach), and a plugin's describer (`ctx.buddi.vision
 * .registerDescriber`, BD-157: the vision plugin's Qwen3.5-2B). The rules
 * that live here and nowhere else:
 *
 * - **Which describer** (`pickDescriber`). The owner's choice pinned in the
 *   setting `vision.describer` (a local Ollama model, the plugin's describer,
 *   or off); else, automatically, a local Ollama vision model (the account's
 *   default when it sees, else its first that does; no guessing by size),
 *   then the plugin's describer on a machine with at least 8 GB of memory.
 *   A pinned choice that is gone falls back to automatic.
 * - **Local only.** An Ollama model is used only on an account whose address
 *   is loopback and that holds no device key (`localVisionModels`), and only
 *   one the host said `sees`: never a cloud model the local Ollama forwards
 *   to ollama.com, pinned or not (a pinned one falls through to automatic).
 *   The request is not let follow a redirect. A plugin's describer runs on
 *   this machine.
 * - **Waiting on the owner.** A plugin describer whose model waits on a
 *   download card answers `pending`: captions are skipped (not a failure,
 *   so no breaker), and `look` says the describer is being set up.
 * - **Captions never hold a turn.** A caption is made once per image (sha256,
 *   engine, revision) and kept in `core.image_captions`, so a restart does not
 *   ask again. One request gets one time budget for all its captions; an
 *   image whose caption is not ready by then goes without one, and the caption
 *   lands in the cache for the next turn.
 * - **The breaker.** A describer that failed or ran out of time is not asked
 *   again for a few minutes: notes say "describer unavailable", `look` answers
 *   in one sentence, and nothing falls through to a download.
 * - **One at a time.** Captions and `look` questions share one queue: one
 *   model, one image. A caption's time limit starts when it leaves the queue,
 *   and one whose request's budget is spent by then is not made at all (the
 *   next turn asks again).
 */
import { totalmem } from 'node:os';
import { activeVisionDescriber, getOwnerProfile, languageTag, type CoreVisionDescriber, type VisionDescribeFacts, type VisionQuestion } from '@buddi/core';
import { lookPrompt, type ImageCaption } from '@buddi/runtime';
import type { Pool } from 'pg';
import type { LocalVisionModel } from './provider-accounts.js';

/** The setting that pins the describer (`DescriberSetting`). */
export const DESCRIBER_SETTING = 'vision.describer';
/** Below this much memory, no plugin describer is picked automatically (OCR only). */
export const MIN_DESCRIBER_MEMORY = 8 * 1024 ** 3;

/**
 * The owner's choice. `auto` (the default): a local Ollama vision model, then
 * the plugin's describer. `ollama`: that model. `plugin`: the plugin's
 * describer even when Ollama has one. `off`: no descriptions.
 */
export type DescriberSetting =
  | { mode: 'auto' }
  | { mode: 'off' }
  | { mode: 'ollama'; accountId?: string; model: string }
  | { mode: 'plugin' };

/** The setting as kept, read leniently: BD-152 kept `{ accountId, model }`, which pins that Ollama model. */
export function parseDescriberSetting(raw: unknown): DescriberSetting {
  const value = (raw && typeof raw === 'object' ? raw : {}) as { mode?: unknown; accountId?: unknown; model?: unknown };
  const model = typeof value.model === 'string' && value.model.trim() !== '' ? value.model : undefined;
  const accountId = typeof value.accountId === 'string' && value.accountId !== '' ? value.accountId : undefined;
  if (value.mode === 'off') return { mode: 'off' };
  if (value.mode === 'plugin') return { mode: 'plugin' };
  if ((value.mode === 'ollama' || value.mode === undefined) && model) return { mode: 'ollama', model, ...(accountId ? { accountId } : {}) };
  return { mode: 'auto' };
}

/** The describer picked: one of the owner's local Ollama models, or a plugin's. */
export type DescriberChoice =
  | { via: 'ollama'; model: LocalVisionModel }
  | { via: 'plugin'; describer: CoreVisionDescriber };

/**
 * The selection order, in one place: the pinned setting, then a local Ollama
 * vision model, then the plugin's describer (only with enough memory, unless
 * the owner pinned it). Null when there is none, or the owner turned it off.
 */
export function pickDescriber(
  setting: DescriberSetting,
  models: readonly LocalVisionModel[],
  plugin: CoreVisionDescriber | undefined,
  memoryBytes: number,
): DescriberChoice | null {
  if (setting.mode === 'off') return null;
  if (setting.mode === 'ollama') {
    const match = models.find((m) => m.model === setting.model && (!setting.accountId || m.accountId === setting.accountId));
    if (match) return { via: 'ollama', model: match };
  }
  if (setting.mode === 'plugin' && plugin) return { via: 'plugin', describer: plugin };
  const ollama = models.find((m) => m.isDefault) ?? models[0];
  if (ollama) return { via: 'ollama', model: ollama };
  if (plugin && memoryBytes >= MIN_DESCRIBER_MEMORY) return { via: 'plugin', describer: plugin };
  return null;
}

/** "this Mac" on a Mac, else "this computer": where a local describer runs, as the owner reads it. */
export function thisMachine(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' ? 'this Mac' : 'this computer';
}

/** A plugin describer's model waits on the owner's yes; the sentence says so. Not a failure. */
export class DescriberPending extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DescriberPending';
  }
}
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
  /** Where it runs, for the owner: "Ollama, on this Mac". */
  where?: string;
  /** One sentence about the picture, in `language`. Throws `DescriberPending` while its model waits on the owner. */
  caption(image: { bytes: Uint8Array; mime: string }, language: string, signal: AbortSignal): Promise<string>;
  /** An answer about the picture (`question.prompt` carries the question, the read text and the instruction). */
  ask(image: { bytes: Uint8Array; mime: string }, question: VisionQuestion, language: string, signal: AbortSignal): Promise<string>;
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
      // The image goes to this address and nowhere else: a redirect (to a
      // cloud host, say) is an error, not followed.
      redirect: 'error',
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
    where: `Ollama, on ${thisMachine()}`,
    caption: (image, language, signal) => call(image.bytes, captionPrompt(language), 120, signal),
    ask: (image, question, language, signal) => call(image.bytes, `${question.prompt}\nAnswer in ${language}.`, 400, signal),
  };
}

/** A describer over a plugin's (`registerDescriber`), bound to who asked so its download card lands in that chat. */
export function pluginDescriber(describer: CoreVisionDescriber, languageTagNow: string, asked: { conversationId?: string; agentId?: string } = {}): DescriberBackend {
  const unwrap = (answer: Awaited<ReturnType<CoreVisionDescriber['caption']>>): string => {
    if ('text' in answer) return answer.text.trim();
    if ('pending' in answer) throw new DescriberPending(answer.pending);
    throw new Error(answer.refused);
  };
  const facts = (language: string, signal: AbortSignal): VisionDescribeFacts => ({ ...asked, language, signal });
  const engine = describer.engine;
  return {
    engine,
    revision: `plugin/${describer.kind}/${describer.revision}/${languageTagNow}`,
    where: `on ${thisMachine()}`,
    caption: async (image, language, signal) => unwrap(await describer.caption(image, facts(language, signal))),
    ask: async (image, question, language, signal) => unwrap(await describer.ask(image, question, facts(language, signal))),
  };
}

export interface ImageDescriberOptions {
  /** Where captions are kept; without one, only in memory. */
  pool?: Pick<Pool, 'query'>;
  /** The models that may describe, as the provider accounts say now. */
  models: () => LocalVisionModel[];
  /** Builds the describer for a choice; Ollama's by default. Tests hand one in. */
  backend?: (choice: LocalVisionModel, languageTag: string) => DescriberBackend;
  /** The plugin describer registered now; core's registry by default. */
  plugin?: () => CoreVisionDescriber | undefined;
  /** Builds the backend over a plugin describer; `pluginDescriber` by default. */
  pluginBackend?: (describer: CoreVisionDescriber, languageTag: string, asked: { conversationId?: string; agentId?: string }) => DescriberBackend;
  /** This machine's memory, in bytes. */
  memoryBytes?: () => number;
  now?: () => number;
  log?: (line: string) => void;
  captionBudgetMs?: number;
  captionLimitMs?: number;
  lookLimitMs?: number;
  breakerMs?: number;
}

/** Who asked: the conversation and agent a plugin describer's card lands in. */
export interface DescribeAsked { conversationId?: string; agentId?: string }

/** What a caption came to inside: the text, a failure (null), or a model waiting on the owner. */
const PENDING = Symbol('pending');
/** A caption not made: its request's budget was spent before its turn in the queue. */
const SKIPPED = Symbol('skipped');

/** The process's describer: the choice, the captions, the breaker and the queue. */
export class ImageDescriber {
  readonly #opts: ImageDescriberOptions;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #memory = new Map<string, string>();
  readonly #inFlight = new Map<string, Promise<string | null | typeof PENDING | typeof SKIPPED>>();
  /** engine -> until when it is left alone. */
  readonly #resting = new Map<string, number>();
  #queue: Promise<unknown> = Promise.resolve();
  #pinned: { value: DescriberSetting; at: number } | null = null;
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

  /** The owner's choice as kept now. */
  async setting(): Promise<DescriberSetting> {
    if (this.#pinned && this.#now() - this.#pinned.at < SETTINGS_TTL_MS) return this.#pinned.value;
    let value: DescriberSetting = { mode: 'auto' };
    if (this.#opts.pool) {
      const { rows } = await this.#opts.pool.query(`select value from core.web_settings where key = $1`, [DESCRIBER_SETTING])
        .catch(() => ({ rows: [] as Array<{ value: unknown }> }));
      value = parseDescriberSetting(rows[0]?.value);
    }
    this.#pinned = { value, at: this.#now() };
    return value;
  }

  /** Keep the owner's choice, and use it from the next image on. */
  async setSetting(setting: DescriberSetting): Promise<void> {
    if (!this.#opts.pool) throw new Error('No database to keep the setting in.');
    await this.#opts.pool.query(
      `insert into core.web_settings (key, value, updated_at) values ($1, $2::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [DESCRIBER_SETTING, JSON.stringify(setting)],
    );
    this.settingChanged();
  }

  /** The local Ollama vision models the owner may pin, and the plugin describer when one is registered. */
  options(): { ollama: LocalVisionModel[]; plugin: { kind: string; engine: string } | null } {
    const plugin = (this.#opts.plugin ?? activeVisionDescriber)();
    return { ollama: this.#opts.models(), plugin: plugin ? { kind: plugin.kind, engine: plugin.engine } : null };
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

  /** The describer to use now, by `pickDescriber`'s order. */
  async choice(): Promise<DescriberChoice | null> {
    const setting = await this.setting();
    const plugin = (this.#opts.plugin ?? activeVisionDescriber)();
    return pickDescriber(setting, this.#opts.models(), plugin, (this.#opts.memoryBytes ?? totalmem)());
  }

  async #backend(asked: DescribeAsked = {}): Promise<{ backend: DescriberBackend; language: string } | null> {
    const choice = await this.choice();
    if (!choice) return null;
    const tag = await this.#languageTag();
    const backend = choice.via === 'ollama'
      ? (this.#opts.backend ?? ollamaDescriber)(choice.model, tag)
      : (this.#opts.pluginBackend ?? pluginDescriber)(choice.describer, tag, asked);
    return { backend, language: languageName(tag) };
  }

  /** The describer in use now, with where it runs, whether or not it is resting; null when there is none. */
  async inUse(): Promise<{ engine: string; where: string; via: DescriberChoice['via'] } | null> {
    const picked = await this.#backend().catch(() => null);
    if (!picked) return null;
    return { engine: picked.backend.engine, where: picked.backend.where ?? '', via: (await this.choice())!.via };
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
    const picked = await this.#backend().catch(() => null);
    if (!picked) return null;
    return this.#isResting(picked.backend.engine) ? null : picked.backend.engine;
  }

  /**
   * The caption of one image, waiting at most until `deadline` (ms since the
   * epoch). Undefined when there is no describer or the caption is not ready
   * in time (it is still made, and kept for the next turn); `unavailable` when
   * the describer is resting or just failed.
   */
  async caption(sha256: string, image: { bytes: Uint8Array; mime: string }, deadline: number, asked: DescribeAsked = {}): Promise<ImageCaption | undefined> {
    const picked = await this.#backend(asked).catch(() => null);
    if (!picked) return undefined;
    const { backend, language } = picked;
    const described = (text: string): ImageCaption => ({ text, engine: backend.engine, ...(backend.where ? { where: backend.where } : {}) });
    const key = `${sha256}:${backend.engine}:${backend.revision}`;
    const kept = await this.#kept(key, sha256, backend);
    if (kept !== undefined) return described(kept);
    if (this.#isResting(backend.engine)) return { unavailable: true, engine: backend.engine };
    let making = this.#inFlight.get(key);
    if (!making) {
      // In the one queue: past the budget, or with the describer resting by
      // then, the caption is not asked for.
      making = this.#enqueue(async () => {
        if (this.#now() >= deadline) return SKIPPED;
        if (this.#isResting(backend.engine)) return null;
        return this.#make(key, sha256, backend, image, language);
      });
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
    if (answer === 'late' || answer === PENDING || answer === SKIPPED) return undefined;
    if (answer === null) return { unavailable: true, engine: backend.engine };
    return described(answer);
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

  /**
   * Make and keep one caption. Null on a failure or time-out, which trips the
   * breaker and is never kept; `PENDING` while the model waits on the owner,
   * which is neither.
   */
  async #make(key: string, sha256: string, backend: DescriberBackend, image: { bytes: Uint8Array; mime: string }, language: string): Promise<string | null | typeof PENDING> {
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
      if (err instanceof DescriberPending) return PENDING;
      this.#trip(backend.engine, controller.signal.aborted
        ? `took longer than ${Math.round(limit / 1000)} s`
        : `failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Answer one question about one image, after the questions before it. The
   * question goes with the read text and the instruction to quote figures
   * from it. Unavailable when there is no describer, it is resting, or it
   * fails now; pending while its model waits on the owner.
   */
  async ask(image: { bytes: Uint8Array; mime: string }, question: string, ocrText = '', asked: DescribeAsked = {}): Promise<LookAnswer> {
    return this.#enqueue(() => this.#askNow(image, { question, ocrText, prompt: lookPrompt(question, ocrText) }, asked));
  }

  /** Run after everything queued before it: the describer answers one image at a time. */
  #enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(job);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #askNow(image: { bytes: Uint8Array; mime: string }, question: VisionQuestion, asked: DescribeAsked): Promise<LookAnswer> {
    const picked = await this.#backend(asked).catch(() => null);
    if (!picked) return { unavailable: 'no describer' };
    const { backend, language } = picked;
    if (this.#isResting(backend.engine)) return { unavailable: backend.engine };
    const limit = this.#opts.lookLimitMs ?? LOOK_LIMIT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      return { text: await backend.ask(image, question, language, controller.signal), engine: backend.engine };
    } catch (err) {
      if (err instanceof DescriberPending) return { pending: err.message, engine: backend.engine };
      this.#trip(backend.engine, controller.signal.aborted
        ? `took longer than ${Math.round(limit / 1000)} s`
        : `failed: ${err instanceof Error ? err.message : String(err)}`);
      return { unavailable: backend.engine };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** What `look` gets back from the describer. */
export type LookAnswer = { text: string; engine: string } | { unavailable: string } | { pending: string; engine: string };

/** "French" for "fr"; the tag itself when the runtime has no name for it. */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}
