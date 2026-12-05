/**
 * Vision readers: who turns an image into text in this process
 * (buddi-planning/specs/vision-processor.md, host API 1.36 `vision`).
 *
 * A plugin registers one through `ctx.buddi.vision.register`; the gateway
 * asks the active one when a model that cannot see is sent an image. Core
 * never knows more about a reader than this shape, the way it knows a
 * channel. One reader is active: the first registered that is still here.
 * Choosing between several in Settings is not built yet. A plugin may also
 * register a describer (`registerDescriber`), which says what a picture shows;
 * the gateway decides when one is used (`gateway/src/describer.ts`).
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

/* ------------------------------------------------------------------ *
 * Describers (BD-157): who says what a picture shows
 * ------------------------------------------------------------------ */

/** Who asked, the owner's language, and the signal that says core stopped waiting. */
export interface VisionDescribeFacts extends VisionReadFacts {
  /** The language to answer in, as a name: "French". */
  language: string;
  /** Aborted when core's time limit ran out: a describer stops its work (kills its process). */
  signal?: AbortSignal;
}

/** One question about one picture, with the text a reader found in it. */
export interface VisionQuestion {
  question: string;
  /** The text a reader found in the image, empty when none. */
  ocrText: string;
  /** The question, that text and the instruction to quote figures from it, ready to send. */
  prompt: string;
}

/** What a describer answers. */
export type VisionDescription =
  /** One line (a caption) or a short answer, in the owner's language. */
  | { text: string }
  /** It cannot describe yet: its model waits on the owner's yes. The sentence says so. */
  | { pending: string }
  /** It will not describe this one; the sentence says why. */
  | { refused: string };

/** A describer as core keeps it: the same engine and revision rules as a reader. */
export interface CoreVisionDescriber {
  /** `<plugin>.<what>`. */
  kind: string;
  plugin: string;
  /** What the model and the owner read: "Qwen3.5-2B". Read at every use. */
  readonly engine: string;
  /** Changes whenever the same image could be described differently: part of the cache key. Read at every use. */
  readonly revision: string;
  caption(image: VisionImage, facts: VisionDescribeFacts): Promise<VisionDescription>;
  ask(image: VisionImage, question: VisionQuestion, facts: VisionDescribeFacts): Promise<VisionDescription>;
}

const describers = new Map<string, CoreVisionDescriber>();

/** Add a describer; the returned function removes exactly this registration. */
export function registerVisionDescriber(describer: CoreVisionDescriber): () => void {
  describers.delete(describer.kind);
  describers.set(describer.kind, describer);
  return () => {
    if (describers.get(describer.kind) === describer) describers.delete(describer.kind);
  };
}

/** The plugin describer in use now (the first registered), or undefined. */
export function activeVisionDescriber(): CoreVisionDescriber | undefined {
  return describers.values().next().value;
}

/** Every registered describer, in registration order. */
export function listVisionDescribers(): Array<Pick<CoreVisionDescriber, 'kind' | 'plugin' | 'engine' | 'revision'>> {
  return [...describers.values()].map(({ kind, plugin, engine, revision }) => ({ kind, plugin, engine, revision }));
}

/** Tests only: forget every describer. */
export function clearVisionDescribers(): void {
  describers.clear();
}
