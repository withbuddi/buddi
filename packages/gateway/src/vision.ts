/**
 * The gateway's side of reading images as text
 * (buddi-planning/specs/vision-processor.md).
 *
 * The runtime asks `readImage` for an image the owner attached when the
 * model cannot see. This answers from the active plugin reader
 * (`ctx.buddi.vision`), through two rules that live here and nowhere else:
 *
 * - **The cache.** One answer per image, keyed by the bytes' sha256, the
 *   reader's engine and its revision, so later turns of the conversation (the
 *   history is hydrated again on every run) and a restart do not read again:
 *   in memory, and in `core.image_texts`. Only text is kept: a failure, a
 *   refusal, a time-out or a pending card never is, so the next turn tries
 *   again.
 * - **The time limits.** One read may take 30 s, and one request's reads
 *   60 s together. An image not read in time goes without its text (with its
 *   caption, when the describer made one).
 * - **The breaker.** A reader that failed or used its whole limit is not
 *   asked again for a few minutes.
 *
 * With no reader registered, a describer's caption still goes alone (BD-157):
 * the model is told what the picture shows, and that no text was read. With
 * neither, this answers null and nothing changes.
 */
import { createHash } from 'node:crypto';
import { RUNTIMES_TOOL, activeVisionReader, type CoreVisionReader } from '@buddi/core';
import { type DescribeImage, type ImageCaption, type ImageReadContext, type ImageReading, type ImageToRead, type ReadImage } from '@buddi/runtime';
import type { Pool } from 'pg';
import { CAPTION_BUDGET_MS, type ImageDescriber } from './describer.js';

/** How often a read that waits on the owner's yes is tried again once he has said it. */
export const READY_POLL_MS = 3_000;
/** How long a download may take before buddi stops waiting to answer the message again. */
export const READY_LIMIT_MS = 15 * 60_000;
/** How many conversations' waiting images are kept. */
const WAITING_MAX = 64;

/**
 * The turn that carries on once the reader is ready: the owner's message is
 * in the history with its image, which the run reads again now.
 */
export const READER_READY_TURN =
  'The image reader is ready now. Read the picture in my earlier message again and answer that message.';
/** The quiet line the thread shows for that turn instead of its words. */
export const READER_READY_STAMP = 'Image reader ready';

/** How long one read may take before the image goes without it. */
export const VISION_READ_TIMEOUT_MS = 30_000;
/** One request's time budget for all its reads, counted from when it began reading images. */
export const VISION_READ_BUDGET_MS = 60_000;
/** How long a reader that failed or ran out of time is left alone. */
export const READER_BREAKER_MS = 3 * 60_000;
/** How many images' text the memory keeps in front of the database. */
const CACHE_MAX = 256;

export interface ImageReaderOptions {
  /** The reader to ask; the active one by default. Tests hand one in. */
  reader?: () => CoreVisionReader | undefined;
  timeoutMs?: number;
  /** One request's time budget for all its reads. */
  readBudgetMs?: number;
  /** How long a reader that failed is left alone. */
  breakerMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** The describer whose one-line caption goes above the text; the process's by default. */
  describer?: () => ImageDescriber | undefined;
  /** One request's time budget for its captions. */
  captionBudgetMs?: number;
  /** Where read text is kept (`core.image_texts`); the process's by default, only memory without one. */
  pool?: () => Pick<Pool, 'query'> | undefined;
}

/** The process's reader, and what it knows about images waiting on the owner's yes. */
export type ImageReader = ReadImage & {
  cacheSize(): number;
  /**
   * Whether a read in this conversation answered "pending" (a model download
   * waits on the owner). With `actionId`, only when that is a card the reader
   * was waiting on: the download cards pending in the conversation when it
   * answered (any, when there was no database to ask).
   */
  waitingIn(conversationId: string, actionId?: string): boolean;
  /** Forget the image waiting in this conversation (the owner said no to the download). */
  stopWaiting(conversationId: string): void;
  /**
   * After the owner's yes: try the waiting image again every few seconds
   * until the reader reads it (true) or gives up, fails or runs out of time
   * (false). The text it reads is cached, so the run that follows does not
   * read again. False at once when nothing waits there.
   */
  whenReady(conversationId: string, options?: { pollMs?: number; limitMs?: number; signal?: AbortSignal }): Promise<boolean>;
};

/** A `ReadImage` over the plugin readers, with its own cache. One per process. */
export function createImageReader(options: ImageReaderOptions = {}): ImageReader {
  const cache = new Map<string, { text: string; engine: string }>();
  const waiting = new Map<string, { image: ImageToRead; ctx: ImageReadContext; actionIds: ReadonlySet<string> | null }>();
  /** reader engine -> until when it is left alone. */
  const resting = new Map<string, number>();
  const timeoutMs = options.timeoutMs ?? VISION_READ_TIMEOUT_MS;
  const readBudgetMs = options.readBudgetMs ?? VISION_READ_BUDGET_MS;
  const breakerMs = options.breakerMs ?? READER_BREAKER_MS;
  const now = options.now ?? Date.now;
  const pick = options.reader ?? activeVisionReader;
  const log = options.log ?? ((line: string) => console.error(line));
  const describerOf = options.describer ?? (() => processDescriber);
  const poolOf = options.pool ?? (() => processTexts);
  const budgetMs = options.captionBudgetMs ?? CAPTION_BUDGET_MS;

  const remember = (key: string, value: { text: string; engine: string }): void => {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  };
  const isResting = (engine: string): boolean => {
    const until = resting.get(engine);
    if (until === undefined) return false;
    if (now() < until) return true;
    resting.delete(engine);
    return false;
  };
  const trip = (reader: CoreVisionReader, why: string): void => {
    resting.set(reader.engine, now() + breakerMs);
    log(`[vision] ${reader.kind} ${why}; not asked again for ${Math.round(breakerMs / 60_000)} min`);
  };
  /** Text kept by an earlier process, under this engine and revision. */
  const keptText = async (sha: string, engine: string, revision: string): Promise<{ text: string; engine: string } | undefined> => {
    const pool = poolOf();
    if (!pool) return undefined;
    const { rows } = await pool.query(
      `select text, read_by as "readBy" from core.image_texts where sha256 = $1 and engine = $2 and revision = $3`,
      [sha, engine, revision],
    ).catch(() => ({ rows: [] as Array<{ text: unknown; readBy: unknown }> }));
    const row = rows[0] as { text?: unknown; readBy?: unknown } | undefined;
    return typeof row?.text === 'string' ? { text: row.text, engine: typeof row.readBy === 'string' ? row.readBy : engine } : undefined;
  };
  /** The download cards pending in a conversation now: what a reader that answered "pending" waits on. Null without a database. */
  const cardsIn = async (conversationId: string): Promise<ReadonlySet<string> | null> => {
    const pool = poolOf();
    if (!pool) return null;
    const { rows } = await pool.query(
      `select a.id from core.actions a join core.approvals p on p.action_id = a.id
        where a.tool = $1 and p.state = 'pending' and a.conversation_id::text = $2`,
      [RUNTIMES_TOOL, conversationId],
    ).catch(() => ({ rows: [] as Array<{ id: unknown }> }));
    return new Set(rows.map((r) => String((r as { id: unknown }).id)));
  };
  const keepText = async (sha: string, engine: string, revision: string, value: { text: string; engine: string }): Promise<void> => {
    await poolOf()?.query(
      `insert into core.image_texts (sha256, engine, revision, text, read_by) values ($1, $2, $3, $4, $5)
       on conflict (sha256, engine, revision) do update set text = excluded.text, read_by = excluded.read_by, created_at = now()`,
      [sha, engine, revision, value.text, value.engine],
    ).catch((err: unknown) => log(`[vision] keeping read text failed: ${err instanceof Error ? err.message : String(err)}`));
  };

  const read = (async (image, ctx): Promise<ImageReading | null> => {
    const reader = pick();
    const describer = describerOf();
    if (!reader && !describer) return null;
    const bytes = Buffer.from(image.data, 'base64');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const startedAt = ctx.startedAt ?? now();
    // The caption is asked for at the same time as the text, and waited for
    // only until the request's one budget runs out.
    const captioning: Promise<ImageCaption | undefined> = describer
      ? describer.caption(sha, { bytes, mime: image.mime }, startedAt + budgetMs, { conversationId: ctx.conversationId, agentId: ctx.agentId }).catch(() => undefined)
      : Promise.resolve(undefined);
    /** No text: the caption alone, when there is one in time; `unread` says why a reader installed read nothing. */
    const captionAlone = async (unread?: string): Promise<ImageReading | null> => {
      const caption = await captioning;
      return caption && !('unavailable' in caption) ? { described: caption, ...(unread ? { unread } : {}) } : null;
    };
    if (!reader) return captionAlone();
    const withCaption = async (reading: { text: string; engine: string }): Promise<ImageReading> => {
      const caption = await captioning;
      return caption ? { ...reading, caption } : reading;
    };
    // Engine and revision are read each time: a reader may switch engines between reads.
    const keyNow = () => `${sha}:${reader.engine}:${reader.revision}`;
    const key = keyNow();
    const kept = cache.get(key) ?? await keptText(sha, reader.engine, reader.revision);
    if (kept !== undefined) {
      // Most recently used goes last, so the cap drops the oldest.
      remember(key, kept);
      return withCaption({ text: kept.text, engine: kept.engine });
    }
    if (isResting(reader.engine)) return captionAlone(`the text reader (${reader.engine}) is resting after a failure`);
    // One budget for every read of the request, each read capped on its own too.
    const left = Math.min(timeoutMs, startedAt + readBudgetMs - now());
    if (left <= 0) {
      log(`[vision] ${reader.kind}: this request's time for reading images ran out; the image went unread`);
      return captionAlone('there was no time left to read it');
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const answer = await Promise.race([
        reader.read(
          { bytes, mime: image.mime, ...(image.filename ? { filename: image.filename } : {}) },
          { conversationId: ctx.conversationId, agentId: ctx.agentId },
        ),
        new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), left); }),
      ]);
      if (answer === 'timeout') {
        // Only a read that had its whole own limit is the reader's fault; one cut short by the budget is not.
        if (left >= timeoutMs) trip(reader, `took longer than ${Math.round(timeoutMs / 1000)} s`);
        else log(`[vision] ${reader.kind}: this request's time for reading images ran out; the image went unread`);
        return captionAlone(`the text reader (${reader.engine}) did not answer in time`);
      }
      if ('text' in answer) {
        const value = { text: answer.text, engine: answer.engine ?? reader.engine };
        // Kept under the reader's engine and revision as they are after the read.
        remember(keyNow(), value);
        await keepText(sha, reader.engine, reader.revision, value);
        if (waiting.get(ctx.conversationId)?.image.artifactId === image.artifactId) waiting.delete(ctx.conversationId);
        return withCaption(value);
      }
      if ('pending' in answer) {
        const actionIds = await cardsIn(ctx.conversationId);
        waiting.delete(ctx.conversationId);
        waiting.set(ctx.conversationId, { image, ctx, actionIds });
        while (waiting.size > WAITING_MAX) waiting.delete(waiting.keys().next().value!);
        return { pending: answer.pending, engine: reader.engine };
      }
      log(`[vision] ${reader.kind} did not read an image: ${answer.refused}`);
      return captionAlone(`the text reader (${reader.engine}) did not read it`);
    } catch (err) {
      trip(reader, `failed: ${err instanceof Error ? err.message : String(err)}`);
      return captionAlone(`the text reader (${reader.engine}) failed`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }) as ImageReader;
  read.cacheSize = () => cache.size;
  read.waitingIn = (conversationId, actionId) => {
    const entry = waiting.get(conversationId);
    if (!entry) return false;
    return actionId === undefined || entry.actionIds === null || entry.actionIds.has(actionId);
  };
  read.stopWaiting = (conversationId) => { waiting.delete(conversationId); };
  read.whenReady = async (conversationId, opts = {}) => {
    if (!waiting.has(conversationId)) return false;
    const pollMs = opts.pollMs ?? READY_POLL_MS;
    const until = Date.now() + (opts.limitMs ?? READY_LIMIT_MS);
    while (Date.now() < until && !opts.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      // Gone: read meanwhile, or the owner said no.
      const entry = waiting.get(conversationId);
      if (!entry) return false;
      // Each try is a request of its own, with its own time budget.
      const answer = await read(entry.image, { ...entry.ctx, startedAt: now() });
      if (answer === null || 'described' in answer) return false;
      if ('text' in answer) return true;
    }
    log(`[vision] stopped waiting for the reader in conversation ${conversationId}`);
    return false;
  };
  return read;
}

/**
 * What a decided download card means for an image waiting on it, for every
 * surface that resumes it: `wait` when the owner said yes to a card the
 * reader was waiting on (read the picture again once it is in place, then
 * answer the message), else `resume` as for any card. A no, an expiry or a
 * failure on such a card forgets the waiting image. Another download card in
 * the same conversation changes nothing for it.
 */
export function readerCardDecided(
  reader: Pick<ImageReader, 'waitingIn' | 'stopWaiting'>,
  action: { tool?: string; conversationId: string | null },
  resume: { actionId: string; state: string },
): 'wait' | 'resume' {
  if (action.tool !== RUNTIMES_TOOL || !action.conversationId || !reader.waitingIn(action.conversationId, resume.actionId)) return 'resume';
  if (resume.state === 'succeeded') return 'wait';
  reader.stopWaiting(action.conversationId);
  return 'resume';
}

/** Where the process keeps read text, set once by `buddi serve`. */
let processTexts: Pick<Pool, 'query'> | undefined;

/** Set (or, with undefined, clear) where the process keeps read text. */
export function useImageTexts(pool: Pick<Pool, 'query'> | undefined): void {
  processTexts = pool;
}

/** The process's describer, set once by `buddi serve` (it needs the provider accounts and the database). */
let processDescriber: ImageDescriber | undefined;

/** Set (or, with undefined, clear) the process's describer. */
export function useImageDescriber(describer: ImageDescriber | undefined): void {
  processDescriber = describer;
}

/** The process's describer, for Settings. */
export function currentImageDescriber(): ImageDescriber | undefined {
  return processDescriber;
}

/** The process's reader: one cache for every surface. */
export const readImage = createImageReader();

/** `look` over a describer: the question goes with the read text and the instruction to quote figures from it. */
export function createDescribeImage(describerOf: () => ImageDescriber | undefined = () => processDescriber): DescribeImage {
  return {
    available: async () => (await describerOf()?.available()) ?? null,
    ask: async (image, question, ocrText, ctx) => {
      const describer = describerOf();
      if (!describer) return { unavailable: 'no describer' };
      return describer.ask({ bytes: Buffer.from(image.data, 'base64'), mime: image.mime }, question, ocrText, { conversationId: ctx.conversationId, agentId: ctx.agentId });
    },
  };
}

/** The process's `look`. */
export const describeImage: DescribeImage = createDescribeImage();
