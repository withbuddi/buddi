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
 *   history is hydrated again on every run) do not read again. Only text is
 *   kept: a failure, a refusal, a time-out or a pending card never is, so the
 *   next turn tries again.
 * - **The time limit.** A reader that does not answer in time is given up
 *   on for this request, and the image goes as it would have without one.
 *
 * With no reader registered, a describer's caption still goes alone (BD-157):
 * the model is told what the picture shows, and that no text was read. With
 * neither, this answers null and nothing changes.
 */
import { createHash } from 'node:crypto';
import { activeVisionReader, type CoreVisionReader } from '@buddi/core';
import { type DescribeImage, type ImageCaption, type ImageReadContext, type ImageReading, type ImageToRead, type ReadImage } from '@buddi/runtime';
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
/** How many images' text the cache keeps. */
const CACHE_MAX = 256;

export interface ImageReaderOptions {
  /** The reader to ask; the active one by default. Tests hand one in. */
  reader?: () => CoreVisionReader | undefined;
  timeoutMs?: number;
  log?: (line: string) => void;
  /** The describer whose one-line caption goes above the text; the process's by default. */
  describer?: () => ImageDescriber | undefined;
  /** One request's time budget for its captions. */
  captionBudgetMs?: number;
}

/** The process's reader, and what it knows about images waiting on the owner's yes. */
export type ImageReader = ReadImage & {
  cacheSize(): number;
  /** Whether a read in this conversation answered "pending" (a model download waits on the owner). */
  waitingIn(conversationId: string): boolean;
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
  const waiting = new Map<string, { image: ImageToRead; ctx: ImageReadContext }>();
  const timeoutMs = options.timeoutMs ?? VISION_READ_TIMEOUT_MS;
  const pick = options.reader ?? activeVisionReader;
  const log = options.log ?? ((line: string) => console.error(line));
  const describerOf = options.describer ?? (() => processDescriber);
  const budgetMs = options.captionBudgetMs ?? CAPTION_BUDGET_MS;

  const read = (async (image, ctx): Promise<ImageReading | null> => {
    const reader = pick();
    const describer = describerOf();
    if (!reader && !describer) return null;
    const bytes = Buffer.from(image.data, 'base64');
    const sha = createHash('sha256').update(bytes).digest('hex');
    // The caption is asked for at the same time as the text, and waited for
    // only until the request's one budget runs out.
    const captioning: Promise<ImageCaption | undefined> = describer
      ? describer.caption(sha, { bytes, mime: image.mime }, (ctx.startedAt ?? Date.now()) + budgetMs, { conversationId: ctx.conversationId, agentId: ctx.agentId }).catch(() => undefined)
      : Promise.resolve(undefined);
    if (!reader) {
      // No text reader: the caption alone, when there is one in time.
      const caption = await captioning;
      return caption && !('unavailable' in caption) ? { described: caption } : null;
    }
    const withCaption = async (reading: { text: string; engine: string }): Promise<ImageReading> => {
      const caption = await captioning;
      return caption ? { ...reading, caption } : reading;
    };
    // Engine and revision are read each time: a reader may switch engines between reads.
    const keyNow = () => `${sha}:${reader.engine}:${reader.revision}`;
    const key = keyNow();
    const kept = cache.get(key);
    if (kept !== undefined) {
      // Most recently used goes last, so the cap drops the oldest.
      cache.delete(key);
      cache.set(key, kept);
      return withCaption({ text: kept.text, engine: kept.engine });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const answer = await Promise.race([
        reader.read(
          { bytes, mime: image.mime, ...(image.filename ? { filename: image.filename } : {}) },
          { conversationId: ctx.conversationId, agentId: ctx.agentId },
        ),
        new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); }),
      ]);
      if (answer === 'timeout') {
        log(`[vision] ${reader.kind} took longer than ${Math.round(timeoutMs / 1000)} s; the image went unread`);
        return null;
      }
      if ('text' in answer) {
        const engine = answer.engine ?? reader.engine;
        // Kept under the reader's engine and revision as they are after the read.
        cache.set(keyNow(), { text: answer.text, engine });
        while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
        if (waiting.get(ctx.conversationId)?.image.artifactId === image.artifactId) waiting.delete(ctx.conversationId);
        return withCaption({ text: answer.text, engine });
      }
      if ('pending' in answer) {
        waiting.delete(ctx.conversationId);
        waiting.set(ctx.conversationId, { image, ctx });
        while (waiting.size > WAITING_MAX) waiting.delete(waiting.keys().next().value!);
        return { pending: answer.pending, engine: reader.engine };
      }
      log(`[vision] ${reader.kind} did not read an image: ${answer.refused}`);
      return null;
    } catch (err) {
      log(`[vision] ${reader.kind} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }) as ImageReader;
  read.cacheSize = () => cache.size;
  read.waitingIn = (conversationId) => waiting.has(conversationId);
  read.whenReady = async (conversationId, opts = {}) => {
    const entry = waiting.get(conversationId);
    if (!entry) return false;
    const pollMs = opts.pollMs ?? READY_POLL_MS;
    const until = Date.now() + (opts.limitMs ?? READY_LIMIT_MS);
    while (Date.now() < until && !opts.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      const answer = await read(entry.image, entry.ctx);
      if (answer === null) return false;
      if ('text' in answer) return true;
    }
    log(`[vision] stopped waiting for the reader in conversation ${conversationId}`);
    return false;
  };
  return read;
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
