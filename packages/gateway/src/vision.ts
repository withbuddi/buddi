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
 * With no reader registered this answers null at once and nothing changes.
 */
import { createHash } from 'node:crypto';
import { activeVisionReader, type CoreVisionReader } from '@buddi/core';
import type { ImageReading, ReadImage } from '@buddi/runtime';

/** How long one read may take before the image goes without it. */
export const VISION_READ_TIMEOUT_MS = 30_000;
/** How many images' text the cache keeps. */
const CACHE_MAX = 256;

export interface ImageReaderOptions {
  /** The reader to ask; the active one by default. Tests hand one in. */
  reader?: () => CoreVisionReader | undefined;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** A `ReadImage` over the plugin readers, with its own cache. One per process. */
export function createImageReader(options: ImageReaderOptions = {}): ReadImage & { cacheSize(): number } {
  const cache = new Map<string, string>();
  const timeoutMs = options.timeoutMs ?? VISION_READ_TIMEOUT_MS;
  const pick = options.reader ?? activeVisionReader;
  const log = options.log ?? ((line: string) => console.error(line));

  const read = (async (image, ctx): Promise<ImageReading | null> => {
    const reader = pick();
    if (!reader) return null;
    const bytes = Buffer.from(image.data, 'base64');
    const key = `${createHash('sha256').update(bytes).digest('hex')}:${reader.engine}:${reader.revision}`;
    const kept = cache.get(key);
    if (kept !== undefined) {
      // Most recently used goes last, so the cap drops the oldest.
      cache.delete(key);
      cache.set(key, kept);
      return { text: kept, engine: reader.engine };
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
        cache.set(key, answer.text);
        while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
        return { text: answer.text, engine: reader.engine };
      }
      if ('pending' in answer) return { pending: answer.pending, engine: reader.engine };
      log(`[vision] ${reader.kind} did not read an image: ${answer.refused}`);
      return null;
    } catch (err) {
      log(`[vision] ${reader.kind} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }) as ReadImage & { cacheSize(): number };
  read.cacheSize = () => cache.size;
  return read;
}

/** The process's reader: one cache for every surface. */
export const readImage = createImageReader();
