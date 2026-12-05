/**
 * Vision readers: who turns an image into text in this process
 * (buddi-planning/specs/vision-processor.md, host API 1.36 `vision`).
 *
 * A plugin registers one through `ctx.buddi.vision.register`; the gateway
 * asks the active one when a model that cannot see is sent an image. Core
 * never knows more about a reader than this shape, the way it knows a
 * channel. One reader is active: the first registered that is still here.
 * Choosing between several in Settings is not built yet.
 */

/** One image to read. */
export interface VisionImage {
  bytes: Uint8Array;
  mime: string;
  filename?: string;
}

/** Who asked, so a reader's card (a model download) lands in the right conversation. */
export interface VisionReadFacts {
  conversationId?: string;
  agentId?: string;
}

/** What a reader answers. */
export type VisionReading =
  /** The text it found, as markdown; empty when there is none. `engine` when another than the reader's own read it. */
  | { text: string; engine?: string }
  /** It cannot read yet: its model waits on the owner's yes. The sentence says so. */
  | { pending: string }
  /** It will not read this one (a format it does not take, a failure); the sentence says why. */
  | { refused: string };

/** A reader as core keeps it. */
export interface CoreVisionReader {
  /** `<plugin>.<what>`. */
  kind: string;
  plugin: string;
  /** What the model and the owner read: "OCRia-nano-1". Read at every use: it may change. */
  readonly engine: string;
  /** Changes whenever the same image could read differently: part of the cache key. Read at every use. */
  readonly revision: string;
  read(image: VisionImage, facts: VisionReadFacts): Promise<VisionReading>;
}

const readers = new Map<string, CoreVisionReader>();

/** Add a reader; the returned function removes exactly this registration. */
export function registerVisionReader(reader: CoreVisionReader): () => void {
  readers.delete(reader.kind);
  readers.set(reader.kind, reader);
  return () => {
    if (readers.get(reader.kind) === reader) readers.delete(reader.kind);
  };
}

/** The reader in use now, or undefined when none is registered. */
export function activeVisionReader(): CoreVisionReader | undefined {
  return readers.values().next().value;
}

/** Every registered reader, in registration order. */
export function listVisionReaders(): Array<Pick<CoreVisionReader, 'kind' | 'plugin' | 'engine' | 'revision'>> {
  return [...readers.values()].map(({ kind, plugin, engine, revision }) => ({ kind, plugin, engine, revision }));
}

/** Tests only: forget every reader. */
export function clearVisionReaders(): void {
  readers.clear();
}
