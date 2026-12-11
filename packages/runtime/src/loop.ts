/**
 * The agent loop. Proposes tool calls, consumes results, persists everything.
 *
 * It never executes an effect itself: every tool call goes through
 * `ToolRegistry.invoke`, which is where the trust model lives. A refusal is not
 * an exception — it comes back to the model as an error-flagged tool_result, so
 * the model can see *that* it was refused and why.
 *
 * Fail closed at startup: an agent naming a tool the registry does not have
 * throws before any provider call is made.
 */
import { APPROVAL_RESUME_SPEAKER, DELEGATE_TOOL_NAME, SYSTEM_TOOLS, collectUntrusted, ownerTurn, surfaceSection, type AgentDefinition, type SurfaceProfile, type CoreToolContext, type ToolRegistry } from '@buddi/core';
import { primeSecretScrubber, scrubDeep, scrubText } from '@buddi/core';
import type {
  CompletionRequest,
  CompletionResponse,
  ContentBlock,
  NativeSearchRecord,
  NeutralMessage,
  RuntimeProvider,
  ToolSchema,
  Usage,
  CompletionDelta,
} from './anthropic.js';
import { ProviderError, isThinkingBlock } from './anthropic.js';
import { NATIVE_SEARCH_SYSTEM_NOTE, planNativeSearch } from './search.js';
import { GROUNDING_RETRY_TEXT, citationSignals, citesUnread } from './grounding.js';
import { languageRetryText, offLanguage } from './language.js';
import { compactObservations } from './projection.js';
import {
  degradeContent,
  degradeMessages,
  DEFAULT_CAPABILITIES,
  type ProviderCapabilities,
} from './capabilities.js';
import {
  assertAttachmentCount,
  hydrateContent,
  hydrateMessages,
  readRefusedImages,
  toArtifactRefBlocks,
  type AttachmentRef,
  type LoadArtifact,
} from './attachments.js';
import {
  ImageReads,
  LOOK_SCHEMA,
  LOOK_TOOL,
  LOOK_UNAVAILABLE,
  lookSettingUp,
  lookAnswerText,
  viewableImages,
  type DescribeImage,
  type ImageReadContext,
  type ImageToRead,
  type ReadImage,
} from './vision.js';

/**
 * The narrow slice of `pg.Pool` the loop needs. Depending on this instead of
 * `Pool` keeps the loop testable with a two-line in-memory stub.
 */
export interface Queryable {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface RunAgentOptions {
  agent: AgentDefinition;
  provider: RuntimeProvider;
  registry: ToolRegistry;
  ctx: CoreToolContext;
  pool: Queryable;
  conversationId: string;
  /** The owner's turn. Omitted only when `resume` carries the turn instead. */
  userMessage?: string;
  /**
   * The owner's own words in `userMessage`, when buddi composed more around
   * them (a mission's prompt under its context material and buddi's English
   * instructions). The reply-language guard reads these, not buddi's text.
   * Defaults to `userMessage`.
   */
  ownerText?: string;
  /**
   * An extra system line appended to the agent's prompt for this run only.
   *
   * Genuinely one-off instructions, and nothing else: "this is the first run,
   * follow the first-run skill". How the surface *renders* is no longer said
   * here — that is `surface` below, a declared profile rather than a sentence
   * each caller writes its own way. Presentation and framing, never policy: it
   * changes no tool, tier or authorization and is not persisted with the agent.
   */
  systemSuffix?: string;
  /**
   * What the agent remembers, rendered as a system-prompt preamble for this run.
   *
   * The runtime holds no memory schema: it asks for a block of text by agent id
   * and prepends it. Whoever wires the run decides where it comes from (the
   * memory plugin, in this build) — and whether there is any memory at all.
   * An empty string means "no block", not an empty heading.
   */
  memoryPreamble?: (agentId: string) => Promise<string>;
  /**
   * Files handed in with this message — a Telegram photo, a dropped statement.
   * Metadata only: the bytes are hydrated for the API call and never persisted
   * into `core.messages`, which stores the reference instead.
   */
  attachments?: AttachmentRef[];
  /**
   * How the runtime gets an attachment's bytes back. Injected because the
   * runtime owns no artifact schema — whoever wires the run points it at the
   * store. Absent means "this run carries no files"; a reference it cannot
   * resolve becomes a visible placeholder, never a silent omission.
   */
  loadArtifact?: LoadArtifact;
  /**
   * How an image the owner attached becomes text for a model that cannot see
   * (`vision.ts`). Injected beside `loadArtifact`: the gateway answers from a
   * plugin's reader, its cache and its time limit. Used only when the
   * provider's row says the model takes no images, or once it turned them
   * down; absent, everything is as it was.
   */
  readImage?: ReadImage;
  /**
   * The describer behind the `look` tool (`vision.ts`). Injected beside
   * `readImage`. `look` is offered only when the model cannot see, a
   * describer is available, and the conversation holds an image.
   */
  describeImage?: DescribeImage;
  /**
   * Told once per batch of the owner's images that went as words (read text,
   * a caption, or both), with who read and who described them: a surface
   * that cannot show a mark on the image (Telegram) says so in the reply.
   */
  onImagesRead?: (report: { artifactIds: string[]; reader: string | null; describer: string | null; describerWhere: string | null }) => void;
  /**
   * "The assistant said something." Awaited, because a surface that answers it
   * by writing to the event log has to have that write *land* before the run
   * moves on — an unawaited write races `run.finished` and can be ordered
   * after it, or lost to a reader tailing the log by id.
   */
  onText?: (text: string) => void | Promise<void>;
  /**
   * The answer as it is being written: a piece of text or of thinking. Never
   * awaited — it is for a page to draw, not for the record, and the record
   * is `onText`.
   */
  onDelta?: (delta: CompletionDelta) => void;
  /**
   * The words streamed through `onDelta` for the turn just written are
   * withdrawn: the grounding guard held that answer back (it cited sources
   * nothing in the run had read), or the reply-language guard did (it was in
   * the wrong language), and the model is answering again. A surface
   * drawing the live text clears it; nothing of it was stored. Never awaited.
   */
  onRetract?: () => void;
  /**
   * Whether a run that runs out of budget says so in the transcript. Default
   * true — the owner is owed the sentence.
   *
   * False for a run the owner is not in the room with: a delegate, or a group
   * member the coordinator brought in. Those runs are capped by the platform
   * (`MAX_NESTED_TURNS`, `MAX_MEMBER_TURNS`), not by the agent's own
   * `maxTurns`, and their answer is quoted into somebody else's — so "Stopped
   * after 8 steps; say continue to go on" would name a number the owner cannot
   * change and offer a continuation nobody can take. The budget still shows up
   * where it belongs: in `stopped` on that run's `run.finished`.
   */
  budgetNotice?: boolean;
  onToolCall?: (name: string, input: unknown) => void;
  /**
   * The same call, answered. Never awaited and never allowed to change the
   * run: a surface uses it to show what a step did — the Telegram surface
   * sends the browser's own screenshot after every `browser.act` — and a
   * throw here must not cost the owner their turn.
   */
  onToolResult?: (name: string, result: { ok: boolean; output?: unknown; error?: string }) => void;
  /**
   * A run inside a shared room (docs/groups.md). The history is the room as
   * this agent is allowed to see it — the projection — instead of the raw
   * rows; every turn this run writes carries `speaker`, and the opening
   * message carries `openingSpeaker` (the owner, or the coordinator that
   * asked). Absent for an ordinary conversation, where nothing changes.
   */
  transcript?: {
    load: () => Promise<NeutralMessage[]>;
    speaker: string;
    openingSpeaker: string;
    /**
     * Applied to the history before every call, not once at the start: tool
     * output the run gathers as it goes has to fit the same cap.
     */
    bound?: (messages: NeutralMessage[]) => NeutralMessage[];
  };
  /**
   * Who the opening turn is from, when it is not simply the owner.
   *
   * Written to the turn's `speaker` column and read by nothing in this file:
   * it is provenance for the surfaces, and the one caller is first run, which
   * sends the instruction that makes a new assistant introduce itself and does
   * not want that instruction read back as something the owner said. The
   * model still sees the turn — it is the prompt — and only the transcript
   * readers leave it out.
   */
  openingSpeaker?: string;
  /**
   * Resuming a run that stopped awaiting an approval.
   *
   * The tool_use that asked for it was already answered (with "awaiting owner
   * approval"), so the outcome comes back as this run's opening turn instead —
   * a tool result delivered late, and said in those words. Exactly one of
   * `userMessage` and `resume` carries the turn; both, or neither, is a defect.
   */
  resume?: ApprovalResume;
  /** Called the moment a tool call becomes a pending approval. */
  onApprovalRequired?: (actionId: string, preview: string) => void;
  /**
   * Every web search the *provider* ran for this run, once it has run them.
   *
   * The seam that keeps native search accountable. The runtime cannot write to
   * `web.fetches` — that is a plugin's schema, and the runtime imports no
   * plugin — so it hands over what it saw and the composition root, which does
   * know `@buddi/tool-web`, records it. Awaited: an audit line that loses a
   * race with the end of the run is not an audit line. It never fails a run;
   * the recorder swallows its own errors, exactly as `recordFetch` already does
   * for `web.search`.
   */
  onNativeSearch?: (searches: readonly NativeSearchEvent[]) => void | Promise<void>;
  /**
   * The environment the search-backend decision is read from. Injected by
   * tests so `BUDDI_SEARCH_PROVIDER` can be forced without touching the
   * process; defaults to `process.env`, as everything else does.
   */
  env?: Record<string, string | undefined>;
  /**
   * Which surface this run belongs to, as the profile the surface declares
   * about itself — `TELEGRAM_SURFACE`, `CLI_SURFACE`, `WEB_SURFACE`,
   * `SCHEDULED_SURFACE`, or one a host defines.
   *
   * Two jobs, and they were one thing all along. Its `id` is the provenance
   * stamped on this run's events, so a transcript still says where a turn came
   * from. Its facts become the generated surface paragraph in the system
   * prompt, so the model knows whether markdown survives, whether the owner can
   * tap a button, and whether there is a canvas — before it answers, rather
   * than having the claim stripped out of the answer afterwards.
   *
   * Omitted means "no surface declared": no paragraph, no provenance. That is
   * an eval or an ad-hoc script, not a place a person is reading.
   */
  surface?: SurfaceProfile;
  /**
   * The caller's own id for this run, recorded alongside the surface.
   *
   * The loop does not generate one — a run is identified by its events and its
   * conversation. This exists so a surface that handed an id to a client
   * (a browser following a stream) can find its own run in the log.
   */
  runId?: string;
  /**
   * What the owner said *while this run was working*.
   *
   * The loop leases from it at one point only: after every tool call of a
   * turn has been answered and before the next model step. What it takes goes
   * into that same tool-results turn, after the results — never into a turn
   * of its own, which would put a user message between a `tool_use` and its
   * `tool_result` and make the history unreplayable. Delivery is acknowledged
   * only once the model has actually been shown it; anything that arrives too
   * late, or that a failed step never carried, stays in the source for the
   * surface to send as the next turn.
   */
  interjections?: InterjectionSource;
  /**
   * The opening turn is already a row in `core.messages`.
   *
   * One caller, and one reason: a surface that stored what the owner typed
   * during the previous run so the thread could show it at once, and is now
   * handing it to this run as its turn. The history load already carries it,
   * so it is neither written a second time nor appended twice — and a turn
   * the owner has already seen keeps the id and the position it had.
   */
  openingPersisted?: boolean;
}

/**
 * One thing the owner added while the agent was working.
 */
export interface Interjection {
  /** Whoever queued it knows it by this. The loop only hands it back. */
  id?: string;
  text: string;
  /**
   * Files the owner sent with it. Hydrated when the loop takes the line — the
   * bytes go to the model in the same tool-results turn as the words — and
   * stored as references, the way an opening turn's files are.
   */
  attachments?: readonly AttachmentRef[];
}

/**
 * Where a run hears about what the owner said while it worked.
 *
 * Lease, then acknowledge — never a destructive read. The loop takes a batch
 * under lease at its safe point, shows it to the model, and only then says
 * the model saw it; if that step never happens (the run is aborted, the
 * provider throws, the turn budget is spent) the batch goes back, and the
 * surface sends it as the next turn instead. A queue that handed its lines
 * out and forgot them would lose exactly the message the owner most wants
 * answered: the one they typed a second before everything stopped.
 */
export interface InterjectionSource {
  /** Everything waiting, in order, marked as being shown to the model. */
  lease(): Promise<readonly Interjection[]> | readonly Interjection[];
  /**
   * The model was shown them, and `messageId` is the turn that carries them,
   * when the caller wrote one.
   */
  deliver(items: readonly Interjection[], messageId?: string): Promise<void> | void;
  /** The step never happened. They are waiting again. */
  release(items: readonly Interjection[]): Promise<void> | void;
}

/**
 * The in-memory queue a surface with no durable store of its own hands to a
 * run: Telegram, and the tests.
 *
 * Deliberately tiny. `push` is synchronous so there is no window in which a
 * line is both accepted and lost; `close` ends it and returns everything the
 * run never acknowledged — leased or still waiting — which is what the
 * surface then sends as the next turn.
 */
export class InterjectionQueue implements InterjectionSource {
  #pending: Interjection[] = [];
  #leased: Interjection[] = [];
  #closed = false;

  /** Is this run still able to take something? */
  get open(): boolean {
    return !this.#closed;
  }

  /** Queue one line. `false` means the run ended first and it was not taken. */
  push(item: Interjection): boolean {
    if (this.#closed) return false;
    if (item.text.trim() === '') return false;
    this.#pending.push(item);
    return true;
  }

  lease(): readonly Interjection[] {
    if (this.#closed || this.#pending.length === 0) return [];
    const taken = this.#pending;
    this.#pending = [];
    this.#leased.push(...taken);
    return taken;
  }

  deliver(items: readonly Interjection[]): void {
    this.#leased = this.#leased.filter((held) => !items.includes(held));
  }

  release(items: readonly Interjection[]): void {
    this.#leased = this.#leased.filter((held) => !items.includes(held));
    this.#pending = [...items, ...this.#pending];
  }

  /** End it, and hand back everything that was never delivered, in order. */
  close(): readonly Interjection[] {
    this.#closed = true;
    const left = [...this.#leased, ...this.#pending];
    this.#leased = [];
    this.#pending = [];
    return left;
  }
}

/**
 * How an interjection is put to the model: as the owner, adding something,
 * mid-work. The framing is the whole point — without it a line arriving
 * between two tool calls reads as a fresh question, and the model starts over
 * instead of taking the correction into what it is already doing.
 *
 * What is *stored* is the owner's own words; only what is sent is framed.
 */
export function interjectionText(texts: readonly string[]): string {
  return texts.map((text) => `the owner adds: ${text.trim()}`).join('\n\n');
}

import type { NativeSearchEvent } from '@buddi/core/plugin';
export type { NativeSearchEvent };

/** How a decided action comes back into the run that proposed it. */
export interface ApprovalResume {
  actionId: string;
  /** The tool the action ran, so a file it saved on approval is recorded as produced. */
  tool?: string;
  /** The approval's state now: 'succeeded', 'failed', 'rejected', 'unknown'… */
  state: string;
  /** What the effect returned, when it ran. */
  result?: unknown;
  error?: string;
}

/**
 * What a run says when it hits its turn budget.
 *
 * One sentence, written here and nowhere else, so the wording is a single
 * fact a test can pin. It names the number the owner would have to change and
 * it ends with the way out, because "continue" is what they were going to
 * type anyway.
 */
/** The most turns a run may spend on own-budget tools beyond its maxTurns (the browser's 200 steps, and some). */
export const MAX_EXEMPT_TURNS = 240;

export function maxTurnsNotice(maxTurns: number): string {
  return `Stopped after ${maxTurns} steps; the work above is where I got to. Say "continue" to go on.`;
}

/** The same courtesy for the other silent ending: one answer that ran too long. */
/**
 * What the model is told about a tool call the length limit cut off.
 *
 * Its arguments never finished, so it was not run. The sentence names the two
 * ways out, because the usual cause is a call that carries its data inline:
 * hundreds of rows typed as JSON will hit the same limit every time.
 */
export const CUT_OFF_CALL_TEXT =
  'This call was cut off at the length limit before its arguments were complete. Send fewer items in one call, or pass a file instead of its contents.';

export const MAX_TOKENS_NOTICE =
  'Stopped: the answer got too long and was cut off. Ask me to continue, or for a shorter version.';

export interface RunResult {
  text: string;
  turns: number;
  /**
   * `awaiting-approval` is not an end: the run is suspendable at that point and
   * `pendingActionId` names what it is waiting for. Everything durable has
   * already been written, so no worker and no transaction stays open.
   */
  stopped: 'end_turn' | 'max_turns' | 'max_tokens' | 'awaiting-approval';
  usage: Usage;
  /** Set only when `stopped === 'awaiting-approval'`. */
  pendingActionId?: string;
  /**
   * The grounding guard's verdict: the answer cited sources, nothing in the
   * run read anything, and asked once to verify it still did not. It was
   * delivered all the same, and the surfaces draw `UNCHECKED_LINE` under it.
   */
  unchecked?: boolean;
  /**
   * What this run actually ran on (docs/architecture.md, "Runtime provider port").
   * Pinned provider, pinned model, credential kind — plus the concrete model
   * the endpoint says it served, which is the one that can differ from the pin.
   */
  snapshot: RunSnapshot;
}

/** The per-run provenance record; written to `core.events` and returned. */
export interface RunSnapshot {
  /** Stable connection identity, never the credential. */
  accountId?: string;
  provider: string;
  credentialKind: string;
  /** The model the agent file / environment pinned. */
  model: string;
  /** What the endpoint reported serving, once it has answered. */
  servedModel?: string;
  capabilities: ProviderCapabilities;
}

/**
 * What the model is told while it waits. It names the action, so the transcript
 * carries the link between the proposal and the decision that follows it.
 */
export function awaitingApprovalText(actionId: string): string {
  return `awaiting owner approval (action ${actionId}); this effect has not happened`;
}

/**
 * The tool result that comes back late, once the owner has decided.
 *
 * Written as a plain user turn because the tool_use it belongs to was already
 * answered before the run suspended: the API requires that, and inventing a
 * second result for the same call would be a lie about what happened.
 */
export function approvalOutcomeText(resume: ApprovalResume): string {
  const head = `tool result (deferred) for action ${resume.actionId}: ${resume.state}`;
  if (resume.state === 'succeeded') {
    return `${head}\nresult: ${JSON.stringify(resume.result ?? null)}`;
  }
  if (resume.state === 'rejected') {
    return `${head}\nThe owner rejected it. Do not propose the same effect again unless asked; say what you will do instead.`;
  }
  if (resume.state === 'unknown') {
    return `${head}\nThe effect was dispatched and never confirmed. Do not retry it: say plainly that it is unresolved.`;
  }
  if (resume.state === 'refused') {
    // The whole reason `refused` exists beside `failed`: this one certainly did
    // not happen, and an agent that reads it as a half-success would go looking
    // for an effect that is not there — or worse, warn the owner about one.
    return `${head}\nNothing was dispatched: the thing you proposed is no longer the thing that was approved.${
      resume.error ? `\nerror: ${resume.error}` : ''
    }\nSay so plainly, and propose it again only if it is still what the owner wants.`;
  }
  return `${head}${resume.error ? `\nerror: ${resume.error}` : ''}`;
}

/* ------------------------------------------------------------------ *
 * Persistence helpers (core.conversations / core.messages / core.events)
 * ------------------------------------------------------------------ */

export async function createConversation(
  pool: Queryable,
  agentId: string,
): Promise<string> {
  const { rows } = await pool.query(
    `insert into core.conversations (agent_id) values ($1) returning id`,
    [agentId],
  );
  const id = rows[0]?.id;
  if (id === undefined || id === null) {
    throw new Error('createConversation: insert returned no id');
  }
  return String(id);
}

/**
 * Stored history, made replayable — without touching what is stored.
 *
 * The transcript is the honest record and keeps whatever happened. The wire is
 * stricter than the record in two ways, and both are 400s rather than nuances:
 *
 *  - **Roles alternate.** Two assistant messages in a row happen now: a run cut
 *    off at `max_tokens` writes the model's truncated turn and then the loop's
 *    own "I stopped" line, with no owner turn between them. They are replayed
 *    as one turn, blocks concatenated in order, so nothing is lost.
 *  - **Every `tool_use` has a `tool_result`.** A turn the provider truncated
 *    mid-call leaves a `tool_use` the loop never dispatched and never
 *    answered. It is dropped from the replay — the model is shown the words it
 *    wrote, not a call it is still owed an answer for.
 *
 * Dropping a block can empty a turn: a truncated turn whose only content *was*
 * that call. An empty content array is itself a 400, and removing the turn
 * puts its neighbours side by side — so turns are merged by role and the empty
 * ones are gone, in one pass, for both roles. Order is preserved throughout,
 * so no `tool_use` is ever separated from the result that answers it.
 *
 * Run on the whole request, opening turn included, because that turn is the
 * one that lands next to whatever the history ended with.
 */
export function normalizeForReplay(messages: readonly NeutralMessage[]): NeutralMessage[] {
  const answered = new Set<string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'tool_result') answered.add(block.tool_use_id);
    }
  }
  const keep = (block: ContentBlock): boolean =>
    block.type !== 'tool_use' || answered.has(block.id);

  const out: NeutralMessage[] = [];
  for (const message of messages) {
    const content = message.content.filter(keep);
    // A turn with nothing left to say is not sent at all — and because it is
    // not sent, the turns either side of it can now be the same role, which
    // the merge below is what handles.
    if (content.length === 0) continue;
    const last = out[out.length - 1];
    if (last && last.role === message.role) {
      last.content = [...last.content, ...content];
      continue;
    }
    out.push({ ...message, content });
  }
  return out;
}

export async function loadMessages(
  pool: Queryable,
  conversationId: string,
): Promise<NeutralMessage[]> {
  const { rows } = await pool.query(
    `select role, content from core.messages
      where conversation_id = $1
      order by created_at asc, id asc`,
    [conversationId],
  );
  return rows.map((r) => ({
    role: r.role === 'assistant' ? 'assistant' : 'user',
    content: normalizeContent(r.content),
  }));
}

/**
 * The artifact ids a tool output names as files it saved, and nothing else.
 * An output that says it saved nothing — a read of a file's program
 * (`source: true`), the same bytes again (`unchanged: true`), a dry run
 * (`dryRun: true`) — names a file it did not make: none of it is produced,
 * so Files does not credit it to the conversation and Telegram does not
 * send it again.
 */
export function producedArtifactIds(output: unknown): string[] {
  if (!output || typeof output !== 'object') return [];
  const marks = output as { source?: unknown; unchanged?: unknown; dryRun?: unknown };
  if (marks.source === true || marks.unchanged === true || marks.dryRun === true) return [];
  const isId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
  const out = output as { artifacts?: unknown; artifactId?: unknown };
  const list = Array.isArray(out.artifacts) ? out.artifacts : [];
  const ids: unknown[] = list.map((item) => (item && typeof item === 'object' ? ((item as { id?: unknown }).id ?? (item as { artifactId?: unknown }).artifactId) : undefined));
  // A tool that saves one file names it as `artifactId` at the top.
  ids.push(out.artifactId);
  return [...new Set(ids.filter(isId))];
}

/**
 * Who made the files a tool result names. A delegation's files were made by
 * the colleague, and they are credited to it in the asking conversation too;
 * every other tool's files are this agent's. Read only off the delegation
 * tool's own output, so no other tool can credit its files to somebody else.
 */
export function producedBy(tool: string, output: unknown, self: string): string {
  if (tool === DELEGATE_TOOL_NAME && output && typeof output === 'object') {
    const agent = (output as { agent?: unknown }).agent;
    if (typeof agent === 'string' && agent.trim() !== '') return agent;
  }
  return self;
}

/** jsonb comes back parsed from `pg`; tolerate a string for other drivers. */
function normalizeContent(raw: unknown): ContentBlock[] {
  const value = typeof raw === 'string' ? safeParse(raw) : raw;
  return Array.isArray(value) ? (value as ContentBlock[]) : [];
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
}

/** One use of an artifact, written with the message that references it. */
interface ArtifactUse {
  artifactId: string;
  kind: 'uploaded' | 'produced';
  agentId: string | null;
}

async function persistMessage(
  pool: Queryable,
  conversationId: string,
  role: 'user' | 'assistant',
  contentBlocks: ContentBlock[],
  speaker?: string,
  uses: readonly ArtifactUse[] = [],
): Promise<string | undefined> {
  /*
   * Scrubbed here (owner-secrets §5, choke point 3's neighbourhood): an owner
   * message may carry a pasted secret, and these rows are what the dashboard
   * serves and what a backup takes. The model never saw the value — the
   * request below was scrubbed before it left — so the assistant's rows are
   * clean in practice; the scrub is the same automaton either way.
   */
  await primeSecretScrubber();
  const content = scrubDeep(contentBlocks) as ContentBlock[];
  if (uses.length === 0) {
    // The column is written only when a room needs it, so a single-agent
    // conversation's rows keep the shape they always had.
    if (speaker === undefined) {
      const { rows } = await pool.query(
        `insert into core.messages (conversation_id, role, content)
         values ($1, $2, $3::jsonb) returning id`,
        [conversationId, role, JSON.stringify(content)],
      );
      return rows[0]?.id === undefined ? undefined : String(rows[0].id);
    }
    const { rows } = await pool.query(
      `insert into core.messages (conversation_id, role, content, speaker)
       values ($1, $2, $3::jsonb, $4) returning id`,
      [conversationId, role, JSON.stringify(content), speaker],
    );
    return rows[0]?.id === undefined ? undefined : String(rows[0].id);
  }
  // The message and the library's record of every file it carries, in one
  // statement: either both land or neither does. An upload already part of
  // another conversation is recorded as reused here, decided in the same
  // statement from the store's row and from the library's own history — an
  // eager upload carries no conversation of its own; its uses do.
  await pool.query(
    `with turn as (
       insert into core.messages (conversation_id, role, content, speaker)
       values ($1, $2, $3::jsonb, $4)
       returning conversation_id
     ), wanted as (
       select (u->>'artifactId')::uuid as artifact_id, u->>'kind' as kind, nullif(u->>'agentId', '') as agent_id
         from jsonb_array_elements($5::jsonb) as u
     )
     insert into core.artifact_uses (artifact_id, conversation_id, kind, agent_id)
     select w.artifact_id, t.conversation_id,
            case when w.kind = 'uploaded' and (
                   (a.conversation_id is not null and a.conversation_id <> t.conversation_id)
                   or exists (select 1 from core.artifact_uses p where p.artifact_id = w.artifact_id and p.conversation_id <> t.conversation_id)
                 ) then 'reused' else w.kind end,
            w.agent_id
       from turn t
       cross join wanted w
       join core.artifacts a on a.id = w.artifact_id
     on conflict (artifact_id, conversation_id, kind, coalesce(agent_id, '')) do nothing`,
    [conversationId, role, JSON.stringify(content), speaker ?? null, JSON.stringify(uses)],
  );
  // The statement that also records artifact uses returns the conversation,
  // not the row: nothing needs this turn's id, and asking for it would mean a
  // second shape for the one statement that must stay atomic.
  return undefined;
}

/** What a screenshot becomes for a model that turned images down. */
export const SCREENSHOT_REFUSED_TEXT = '(A screenshot was taken but this model does not take images. The text observation above is what it saw.)';
/** What any other image becomes for that model. */
export const IMAGE_REFUSED_TEXT = '(An image was here but this model does not take images.)';
/** What a model that takes no images reads where a tool's picture would have been (`artifacts.view`). */
export const IMAGE_NOT_SENT_TEXT = '(The picture the tool result mentions was not sent: this model does not take images. Tell the owner you cannot look at it here.)';

/**
 * Replace every image block in the outgoing messages with a line of text,
 * in place. A screenshot says the text observation is what the model saw.
 * Returns whether there was anything to replace.
 */
function dropImages(messages: NeutralMessage[], ephemeral: ReadonlySet<ContentBlock>, pictures: ReadonlySet<ContentBlock> = new Set()): boolean {
  let replaced = false;
  for (const message of messages) {
    if (!message.content.some((b) => b.type === 'image')) continue;
    replaced = true;
    message.content = message.content.map((b) => b.type !== 'image' ? b
      : { type: 'text', text: ephemeral.has(b) && !pictures.has(b) ? SCREENSHOT_REFUSED_TEXT : IMAGE_REFUSED_TEXT });
  }
  return replaced;
}

async function appendEvent(
  pool: Queryable,
  kind: string,
  payload: unknown,
  conversationId: string,
): Promise<void> {
  await pool.query(
    `insert into core.events (kind, conversation_id, payload)
     values ($1, $2, $3::jsonb)`,
    [kind, conversationId, JSON.stringify(payload ?? null)],
  );
}

/* ------------------------------------------------------------------ *
 * Tool selection — fail closed before the first API call
 * ------------------------------------------------------------------ */

export function selectTools(registry: ToolRegistry, agent: AgentDefinition): ToolSchema[] {
  const specs = new Map(registry.list().map((s) => [s.name, s]));
  const selected: ToolSchema[] = [];
  for (const name of new Set([...agent.tools, ...SYSTEM_TOOLS.filter(name => specs.has(name))])) {
    const spec = specs.get(name);
    if (!spec) {
      throw new Error(
        `agent '${agent.id}' requires tool '${name}', which is not registered`,
      );
    }
    selected.push({
      name: spec.name,
      description: spec.description,
      input_schema: spec.inputSchema,
    });
  }
  return selected;
}

/**
 * What goes into `core.messages`, which is not quite what went over the wire.
 *
 * `provider_native` blocks are dropped, `redacted_thinking` aside. Two reasons, and both matter. They are
 * one vendor's private shapes, and a conversation can be continued by an agent
 * on another provider tomorrow — posting Anthropic's `server_tool_use` to
 * OpenAI is a 400 waiting to happen. And they carry untrusted search results:
 * page extracts strangers wrote, which would otherwise be replayed into every
 * future turn of this conversation for ever. The model's answer keeps the
 * citations; the raw results do not need to outlive the turn that used them.
 */
export function persistable(content: readonly ContentBlock[]): ContentBlock[] {
  // `redacted_thinking` is kept: it is the API's own encrypted thinking, no
  // stranger's words, and the turn is not the one it signed without it.
  const kept = content.filter((b) => b.type !== 'provider_native' || isThinkingBlock(b));
  if (kept.length === content.length) return kept;
  // Something else was dropped, so the signed thinking left behind no longer
  // sits where the API put it, and replaying it would be refused. Its words
  // stay for the page; its signature goes, so it is never sent back.
  return kept.map((b) => (b.type === 'thinking' && b.signature !== undefined ? { type: 'thinking', text: b.text } : b));
}

function textOf(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/**
 * One thing the model said, and whether it said it on its way to a tool call.
 */
export interface SpokenBlock {
  readonly text: string;
  /** The same turn also called a tool: the model kept working after this. */
  readonly beforeToolCall: boolean;
}

/**
 * The longest a line may be and still be read as "let me check that".
 *
 * Deliberately small. The cost of the two mistakes is not symmetric: a preamble
 * that survives reads as a slightly chatty answer, while a draft that does not
 * is information the owner never sees. Anything a model writes *for* the owner —
 * a drafted reply, a summary, a list — is longer than this or contains a line
 * break, and both of those keep it.
 */
const PREAMBLE_MAX_CHARS = 120;

/**
 * Is this the "thinking out loud before a tool call" line, rather than an
 * answer? Three conditions, all required, all checkable:
 *
 *   1. the same turn called a tool, so this was not the model's last word;
 *   2. it is a single line — no paragraph, no list, no draft;
 *   3. it is at most `PREAMBLE_MAX_CHARS` long.
 *
 * The surfaces already say that work is happening: the terminal spinner and
 * Telegram's progress note name each tool as it is called. A twelfth restating
 * of "let me look that up" adds nothing they do not already show.
 */
export function isPreamble(block: SpokenBlock): boolean {
  if (!block.beforeToolCall) return false;
  const text = block.text.trim();
  if (text === '' || text.includes('\n')) return false;
  return text.length <= PREAMBLE_MAX_CHARS;
}

/**
 * A run's answer: everything the model said to the owner in that run, in order.
 *
 * Blocks are joined with a blank line. Two blocks either side of a tool call
 * are usually continuous prose, and a blank line between them reads as a
 * paragraph break rather than as a seam — where joining them tightly would run
 * a draft's last sentence into the next one.
 *
 * Preambles are dropped, *unless* dropping them would leave the run mute: a run
 * whose only words were "let me check that" still says that, because a silent
 * answer is worse than a redundant one.
 */
export function joinSpoken(blocks: readonly SpokenBlock[]): string {
  const said = blocks.filter((b) => b.text.trim() !== '');
  const kept = said.filter((b) => !isPreamble(b));
  const use = kept.length > 0 ? kept : said;
  return use
    .map((b) => b.text.trim())
    .join('\n\n')
    .trim();
}

/**
 * The system prompt for one run, in one fixed order:
 *
 *   memory → the agent's own prompt (persona + generated tail)
 *          → the generated surface paragraph → the one-off suffix
 *
 * Memory goes first and the persona second on purpose — the persona's rules are
 * the last word the model reads before the generated sections, so a remembered
 * line can never read as an override of them. The surface paragraph follows the
 * persona because it is authoritative over it: a persona that likes tables does
 * not get tables on Telegram. The one-off suffix is last because it is the only
 * part that is about *this* turn.
 *
 * The order is fixed rather than caller-chosen so that two surfaces composing
 * the same agent produce the same prompt shape, and a diff of two transcripts
 * is a diff of the facts and not of the assembly.
 */
export function composeSystem(
  systemPrompt: string,
  systemSuffix?: string,
  memoryPreamble?: string,
  surface?: SurfaceProfile,
  /**
   * The generated web-search paragraph, when the provider is doing the
   * searching. It sits with the surface section rather than with the suffix
   * because it is the same kind of thing: a platform fact about this run that
   * the persona does not get to override.
   */
  webSearchNote?: string,
): string {
  const memory = (memoryPreamble ?? '').trim();
  const parts = [
    systemPrompt,
    ...(surface ? [surfaceSection(surface)] : []),
    ...((webSearchNote ?? '').trim() === '' ? [] : [(webSearchNote as string).trim()]),
    ...((systemSuffix ?? '').trim() === '' ? [] : [(systemSuffix as string).trim()]),
  ];
  const body = parts.join('\n\n');
  return memory === '' ? body : `${memory}\n\n${body}`;
}

/* ------------------------------------------------------------------ *
 * The loop
 * ------------------------------------------------------------------ */

/**
 * Owner-level runs in progress in this process — the dashboard's, Telegram's,
 * the terminal's and the job queue's alike; a delegate's run is part of the
 * run that asked for it. The footer's "N agents working" reads it.
 */
let runsInProgress = 0;

/** How many top-level agent runs are in progress right now, from every surface. */
export function runningAgentRuns(): number {
  return runsInProgress;
}

export async function runAgent(opts: RunAgentOptions): Promise<RunResult> {
  const counted = (opts.ctx.delegationDepth ?? 0) === 0;
  if (counted) runsInProgress += 1;
  try {
    return await runAgentOnce(opts);
  } finally {
    if (counted) runsInProgress -= 1;
  }
}

async function runAgentOnce(opts: RunAgentOptions): Promise<RunResult> {
  const { agent, provider, registry, ctx, pool, conversationId, userMessage } = opts;
  const budgetNotice = opts.budgetNotice ?? true;
  ctx.signal?.throwIfAborted();
  const resume = opts.resume;

  // A turn comes from the owner or from a decided approval — never from both,
  // and never from neither.
  if ((userMessage === undefined) === (resume === undefined)) {
    throw new Error('runAgent: pass exactly one of userMessage and resume');
  }
  const openingText = resume ? approvalOutcomeText(resume) : (userMessage as string);

  // Fail closed: unknown tool names are a configuration defect, not a runtime
  // refusal — and they are caught before a single token is sent anywhere.
  const granted = selectTools(registry, agent);

  /*
   * What this provider can carry, asked *before* a request is built rather than
   * discovered as a 400 with the owner's file already in the body. An adapter
   * that does not declare a matrix is treated as the native wire.
   */
  const capabilities = provider.capabilities ?? DEFAULT_CAPABILITIES;

  /*
   * Who searches for this agent, decided once, before the first request.
   *
   * The owner's grant is provider-agnostic on purpose: `tools: [web.*]` says
   * "this agent may use the web", and nothing in an agent file names a backend.
   * What that grant *resolves to* is not: on a provider that searches
   * server-side the model is shown `web.read` and `web.status` and no
   * `web.search`, because handing it two ways to do one thing is how a model
   * ends up doing it twice — once natively, once through Tavily, two bills and
   * two sets of results to reconcile. On every other provider the grant
   * resolves exactly as it did before this existed.
   */
  const search = planNativeSearch({
    capabilities,
    grantedTools: granted.map((t) => t.name),
    ...(opts.env ? { env: opts.env } : {}),
  });
  const tools = search.enabled
    ? granted.filter((t) => !search.withheld.includes(t.name))
    : granted;
  const allowedTools = new Set(tools.map((tool) => tool.name));

  const snapshot: RunSnapshot = {
    ...(agent.provider.accountId ? { accountId: agent.provider.accountId } : {}),
    provider: agent.provider.kind,
    credentialKind: agent.provider.credential.kind,
    model: agent.provider.model,
    capabilities,
  };
  const memory = opts.memoryPreamble ? await opts.memoryPreamble(agent.id) : '';
  // The run's own agent and grant go along: a paragraph that is only for an
  // agent holding certain tools (the learning one) is decided by the grant.
  // The owner's words ride along, so the context can name a story of today's
  // edition the message is about (the gateway's edition origin line).
  const platformContext = await ctx.systemContext?.({
    agentId: agent.id,
    tools: tools.map((t) => t.name),
    ...(userMessage !== undefined ? { message: userMessage } : {}),
    // So the context can say what the owner changed here since the last turn.
    conversationId,
  });
  const system = composeSystem(
    agent.systemPrompt,
    [opts.systemSuffix, platformContext?.prompt].filter(Boolean).join('\n\n'),
    memory,
    opts.surface,
    search.enabled ? NATIVE_SEARCH_SYSTEM_NOTE : undefined,
  );

  // Provenance for every tool call this run makes. The caller's context is not
  // mutated: it is shared across runs, and a run's identity is its own.
  // Provenance rides along: a gated call records the job it belongs to on the
  // action, which is how the decision later finds the run that is suspended.
  // The surface rides along too: a delegated run reaches the same screen as the
  // run that asked for it, so the delegate must be told about that screen.
  /** An action a tool reported the run must wait on, without gating itself. */
  let suspendedBy: string | undefined;
  const toolCtx: CoreToolContext = {
    ...ctx,
    suspend: (actionId: string) => { suspendedBy = actionId; },
    ...(platformContext ? { timezone: platformContext.timezone } : {}),
    conversationId,
    agentId: agent.id,
    // A delegate holds only what the delegation tool passed down (an owner
    // conversation with a browser session); core checks the rest every call.
    sessionTools: registry.list()
      .filter((t) => t.tier === 'session' && allowedTools.has(t.name))
      .map((t) => t.name)
      .filter((name) => (ctx.delegationDepth ?? 0) === 0 || ctx.delegatedSession?.includes(name) === true),
    ...(opts.surface ? { surface: opts.surface } : {}),
    // So `web.status` can answer "can I search right now?" truthfully for *this*
    // agent. Without it the plugin would report the Tavily key's state to an
    // agent whose searches never touch Tavily.
    ...(search.enabled
      ? { nativeSearch: { provider: snapshot.provider, maxUses: search.maxUses } }
      : {}),
  };

  // Attachments: cap first, hydrate second, persist third. The caps fail closed
  // before anything is written, so an over-limit message leaves no half-state.
  const attachments = opts.attachments ?? [];
  assertAttachmentCount(attachments);

  // Observations the run has finished with are reduced to a line before the
  // history is replayed: a browser session is mostly page trees it already
  // acted on, and carrying all of them is what ends the conversation early.
  // The stored transcript is untouched (`compactObservations`).
  const history = compactObservations(
    opts.transcript ? await opts.transcript.load() : await loadMessages(pool, conversationId),
  );
  // Images become text for a model that cannot see, when a reader is wired.
  const reads = opts.readImage ? new ImageReads(opts.readImage, { conversationId, agentId: agent.id }) : undefined;
  const blindReads = capabilities.multimodalImage ? undefined : reads;
  // Stored history carries artifact_ref blocks; the provider needs the bytes.
  const replayed = await hydrateMessages(history, opts.loadArtifact, blindReads ? { reads: blindReads } : {});

  // Files sent with no words: the turn is the files alone. Providers refuse an
  // empty text block, and each file already carries its own note to the model.
  const userBlocks: ContentBlock[] = [
    ...(openingText.trim() === '' && attachments.length > 0 ? [] : [{ type: 'text' as const, text: openingText }]),
    ...toArtifactRefBlocks(attachments),
  ];
  const sentUserBlocks = await hydrateContent(userBlocks, opts.loadArtifact, {
    enforceCaps: true,
    ...(blindReads ? { reads: blindReads } : {}),
  });
  /*
   * `look`, planned once like native search: a model that cannot see may ask
   * a describer about an image the owner sent in this conversation, when one
   * is available now. Never a tool's picture; never for a model that sees.
   */
  const viewable = viewableImages([...history, { content: userBlocks }]);
  const lookCtx: ImageReadContext = { conversationId, agentId: agent.id };
  const lookBy = !capabilities.multimodalImage && opts.describeImage && opts.loadArtifact && viewable.size > 0 && !allowedTools.has(LOOK_TOOL)
    ? await opts.describeImage.available(lookCtx).catch(() => null)
    : null;
  const offeredTools = lookBy ? [...tools, LOOK_SCHEMA] : tools;
  /** One `look` call: one image of this conversation. Calls run one at a time (the turn's loop awaits each; the describer queues). */
  const look = async (input: unknown): Promise<{ ok: true; output: string } | { ok: false; reason: 'invalid-args'; message: string }> => {
    const { artifact_id: id, question } = (input ?? {}) as { artifact_id?: unknown; question?: unknown };
    if (typeof id !== 'string' || typeof question !== 'string' || question.trim() === '') {
      return { ok: false, reason: 'invalid-args', message: 'look takes one artifact_id and one question.' };
    }
    const known = viewable.get(id);
    if (!known) {
      return { ok: false, reason: 'invalid-args', message: 'That is not an image in this conversation: look only at an image the owner sent here, by the artifact id its note carries.' };
    }
    const loaded = await opts.loadArtifact!(id).catch(() => null);
    if (!loaded) return { ok: false, reason: 'invalid-args', message: 'That image could not be loaded.' };
    const image: ImageToRead = { artifactId: id, mime: loaded.mime || known.mime, filename: known.filename ?? null, data: loaded.data };
    // The text a reader found goes with the question (cached: it was read for the note).
    const reading = opts.readImage ? await opts.readImage(image, lookCtx).catch(() => null) : null;
    const ocr = reading && 'text' in reading ? reading.text : '';
    const answer = await opts.describeImage!.ask(image, question, ocr, lookCtx).catch(() => ({ unavailable: LOOK_UNAVAILABLE }));
    return { ok: true, output: 'unavailable' in answer ? LOOK_UNAVAILABLE : 'pending' in answer ? lookSettingUp(answer.engine) : lookAnswerText(image, answer) };
  };
  // What is persisted is the reference, never the base64.
  // The library learns of the use in the same statement that writes the
  // reference: a file the owner sent here, or one first saved elsewhere and
  // sent again. One statement, so the two can never disagree.
  // A run resumed on an approved action carries that action's result in this
  // turn; when the tool saves files, they are recorded as produced here, the
  // same as an immediate result would have been.
  const resumedProduced: ArtifactUse[] = resume?.state === 'succeeded' && resume.tool && registry.lookup(resume.tool)?.producesArtifacts
    ? producedArtifactIds(resume.result).map((id) => ({ artifactId: id, kind: 'produced' as const, agentId: producedBy(resume.tool!, resume.result, agent.id) }))
    : [];
  // A resumed run's opening turn is the decided approval coming back, not the
  // owner speaking: it is stamped as such so no transcript draws it as theirs.
  const openingSpeaker =
    opts.transcript?.openingSpeaker ?? opts.openingSpeaker ?? (resume ? APPROVAL_RESUME_SPEAKER : undefined);
  if (!opts.openingPersisted) {
    await persistMessage(pool, conversationId, 'user', userBlocks, openingSpeaker, [
      ...attachments.map((a) => ({ artifactId: a.artifactId, kind: 'uploaded' as const, agentId: null })),
      ...resumedProduced,
    ]);
  }
  // Degrade what the provider cannot carry into a placeholder the model can
  // read and talk about. Only what is *sent* changes: the persisted turn above
  // still holds the artifact reference, so the same history sent to a provider
  // that accepts documents tomorrow still carries the real file.
  // A turn the surface already stored is already *in* the history that was
  // just loaded: appending it here would show the model the same words twice.
  // Last, and over the whole request: what the history ended with decides
  // whether the opening turn is adjacent to a turn of its own role.
  const messages: NeutralMessage[] = normalizeForReplay(degradeMessages(
    opts.openingPersisted ? [...replayed] : [...replayed, { role: 'user', content: sentUserBlocks }],
    capabilities,
  ));
  const ephemeralImages = new Set<ContentBlock>();
  /** The ephemeral images that are a file a colleague made, not a screenshot. */
  const pictures = new Set<ContentBlock>();
  /**
   * The model turned images down: its provider kind takes them, this model
   * does not. Nothing more is sent as a picture for the rest of the run; the
   * tools' text observations carry on alone.
   */
  let imagesRefused = false;
  /** Says which of the owner's images went as text, once each: the surfaces mark those messages. */
  const reportReads = async (): Promise<void> => {
    const ids = reads?.takeUnreported() ?? [];
    if (ids.length === 0) return;
    await appendEvent(
      pool,
      'run.read-as-text',
      { artifactIds: ids, engine: reads!.engine ?? null, describer: reads!.describer ?? null, describerWhere: reads!.describerWhere ?? null, describedIds: ids.filter((id) => reads!.described.has(id)), model: snapshot.model, ...(opts.runId ? { runId: opts.runId } : {}) },
      conversationId,
    );
    opts.onImagesRead?.({
      artifactIds: ids,
      reader: reads!.engine ?? null,
      describer: reads!.describer ?? null,
      describerWhere: reads!.describerWhere ?? null,
    });
  };
  await reportReads();
  /*
   * A decided call coming back with a picture — a colleague's image, after
   * the owner approved the tool that made it — is shown with the result, the
   * same as an immediate one would have been: once, and never stored.
   */
  const opening = messages[messages.length - 1];
  if (resume?.state === 'succeeded' && resume.tool && capabilities.multimodalImage && opening?.role === 'user' && !opts.openingPersisted) {
    try {
      const picture = await registry.image(resume.tool, resume.result, toolCtx);
      if (picture) {
        const block: ContentBlock = { type: 'image', ...picture };
        ephemeralImages.add(block);
        if (resume.tool === DELEGATE_TOOL_NAME) pictures.add(block);
        opening.content = [...opening.content, block];
      }
    } catch { /* The result stands on its own; a picture that cannot be read costs the picture. */ }
  }

  await appendEvent(
    pool,
    resume ? 'run.resumed' : 'run.started',
    {
      agentId: agent.id,
      tools: offeredTools.map(t => t.name),
      maxTurns: agent.maxTurns,
      // The per-run snapshot: which company this run's data went to, on which
      // model, under which credential. Written before the first call, so it is
      // on record even if the call never comes back.
      provider: snapshot.provider,
      credentialKind: snapshot.credentialKind,
      ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}),
      model: snapshot.model,
      capabilities: snapshot.capabilities,
      // Which backend honours this run's web grant, and why. On record before
      // the first call, like the rest of the snapshot.
      webSearch: { native: search.enabled, reason: search.reason, maxUses: search.maxUses },
      // The profile's *id*, not the profile: the event log records where the
      // run came from, and the capability facts are already in the prompt.
      ...(opts.surface ? { surface: opts.surface.id } : {}),
      ...(opts.runId ? { runId: opts.runId } : {}),
      ...(resume ? { actionId: resume.actionId, approvalState: resume.state } : {}),
    },
    conversationId,
  );

  const usage: Usage = { input: 0, output: 0 };
  let turns = 0;
  let stopped: RunResult['stopped'] = 'max_turns';
  /**
   * Everything the model said this run, in order. Not the last thing it said:
   * a run that drafts a reply, calls a tool and then adds a closing line said
   * both, and the owner is owed both. See `joinSpoken`.
   */
  const spoken: SpokenBlock[] = [];
  /** The action this run is waiting on, once one exists. */
  let pendingActionId: string | undefined;
  // Run-local: only a successful declared question tool can close dispatch.
  // The next owner turn starts with a fresh boundary, not a permanent grant.
  let waitingForOwner = false;
  /** Turns spent only on own-budget tools: not counted against maxTurns. */
  let exemptTurns = 0;
  /**
   * The grounding guard (docs/system-context.md, Grounding). `read` turns true
   * at the first tool call or delegation that came back successfully, or the
   * first native search of the run. A call that was unknown, refused,
   * truncated, failed or still waits on the owner read nothing; until
   * something did, an answer that cites sources cited them from memory. `regrounded`:
   * that answer was held back once and the model asked to verify.
   */
  let read = false;
  let regrounded = false;
  /**
   * The latest answer a guard held back (grounding or language), delivered if
   * the retry says nothing. One slot for both, so a fallback never brings
   * back an answer an earlier guard had already replaced.
   */
  let heldBack: { content: ContentBlock[]; text: string } | undefined;
  let unchecked = false;
  /**
   * The reply-language guard (docs/system-context.md, Reply language).
   * `relanguaged`: an answer in the wrong language was held back once and the
   * model asked to answer in the owner's; whatever comes next is delivered.
   * One retry per turn across both guards: neither fires after the other.
   */
  let relanguaged = false;
  /**
   * What the owner added, leased for the step that has not happened yet.
   *
   * Held between the safe point that took it and the provider call that shows
   * it to the model. Acknowledged after that call comes back, and handed back
   * to the queue if it never does — a line the model was never shown is a
   * line the owner is still waiting on.
   */
  let inFlight: readonly Interjection[] = [];
  let inFlightMessageId: string | undefined;
  const letGo = async (): Promise<void> => {
    if (inFlight.length === 0) return;
    const held = inFlight;
    inFlight = [];
    inFlightMessageId = undefined;
    try {
      await opts.interjections?.release(held);
    } catch {
      // The queue's own bookkeeping must not turn a failed turn into a
      // second failure; the durable state is already the truth.
    }
  };

  try {
  while (turns - exemptTurns < agent.maxTurns && turns < agent.maxTurns + MAX_EXEMPT_TURNS) {
    ctx.signal?.throwIfAborted();
    turns++;
    /*
     * Choke point 3 of the scrub (owner-secrets §5): the request assembled for
     * the provider, the last step before a model. An owner message with a
     * pasted secret, a tool result a scrub elsewhere missed, a system line
     * quoting one — none of it crosses to the provider.
     */
    await primeSecretScrubber();
    const request = (): CompletionRequest => ({
      system: scrubText(
        waitingForOwner
          ? `${system}\n\nYou have asked the owner a question. Finish by stating that question and wait for their answer. Do not call more tools or claim the pending work is done.`
          : system,
      ),
      messages: scrubDeep(opts.transcript?.bound ? opts.transcript.bound(messages) : messages),
      tools: waitingForOwner ? [] : offeredTools,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(search.enabled && !waitingForOwner ? { nativeSearch: { maxUses: search.maxUses } } : {}),
      ...(agent.thinking ? { thinking: agent.thinking } : {}),
      ...(opts.onDelta ? { onDelta: opts.onDelta } : {}),
      // Groups this conversation's calls in the provider's prompt cache.
      cacheKey: conversationId || agent.id,
    });
    let res: CompletionResponse;
    try {
      res = await provider.complete(request());
    } catch (err) {
      // A model that does not take images, behind a provider kind that does:
      // the pictures become a line of text and the turn is sent once more.
      // Not an error for the owner; one event records it.
      const refused = err instanceof ProviderError && err.reason === 'images-unsupported';
      if (!refused || imagesRefused) throw err;
      // The owner's images go as the text a reader finds in them, when one is
      // wired; whatever is left (tool pictures, an image no reader took)
      // becomes the usual line.
      const read = reads ? await readRefusedImages(messages, reads) : 0;
      if (!dropImages(messages, ephemeralImages, pictures) && read === 0) throw err;
      imagesRefused = true;
      await reportReads();
      await appendEvent(
        pool,
        'run.images-refused',
        { model: snapshot.model, ...(opts.runId ? { runId: opts.runId } : {}) },
        conversationId,
      );
      res = await provider.complete(request());
    }
    // The model has seen whatever was handed to it with the last turn's tool
    // results. Only now is it delivered: before this, the call could still
    // have failed and the words gone nowhere.
    if (inFlight.length > 0) {
      const held = inFlight;
      const messageId = inFlightMessageId;
      inFlight = [];
      inFlightMessageId = undefined;
      await opts.interjections?.deliver(held, messageId);
    }
    ctx.signal?.throwIfAborted();
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    if (res.usage.cacheRead) usage.cacheRead = (usage.cacheRead ?? 0) + res.usage.cacheRead;
    if (res.usage.cacheWrite) usage.cacheWrite = (usage.cacheWrite ?? 0) + res.usage.cacheWrite;
    if (res.usage.webSearches) {
      usage.webSearches = (usage.webSearches ?? 0) + res.usage.webSearches;
    }
    // The concrete model, as the endpoint reports it — an alias resolving to a
    // dated snapshot is exactly what the pin cannot tell you.
    if (res.model) snapshot.servedModel = res.model;

    const assistantContent = res.content;
    // What is *sent back* keeps the provider's own blocks — a paused turn is
    // only continuable with them. What is *stored* does not: see `persistable`.
    messages.push({ role: 'assistant', content: assistantContent });

    // The audit line for a search nobody dispatched. Written before the run can
    // end, and before the next request, so the order in the log is the order it
    // happened in.
    if (res.searches && res.searches.length > 0) {
      const events: NativeSearchEvent[] = res.searches.map((record) => ({
        ...record,
        agentId: agent.id,
        conversationId,
        provider: snapshot.provider,
      }));
      await appendEvent(pool, 'web.searched', { native: true, searches: events }, conversationId);
      try {
        await opts.onNativeSearch?.(events);
      } catch {
        // An audit sink that throws does not fail a turn the owner is waiting
        // on — the same rule `recordFetch` applies to its own writes.
      }
    }

    const toolUses = assistantContent.filter(
      (b): b is Extract<ContentBlock, { type: 'tool_use' }> => b.type === 'tool_use',
    );

    let turnText = textOf(assistantContent);
    let delivered = assistantContent;
    if ((res.searches?.length ?? 0) > 0) read = true;

    /*
     * The grounding guard. A final answer, in a run that read nothing — no
     * tool, no colleague, no search, not a decided approval coming back — that
     * names sources the conversation never held was written from memory. It is
     * not delivered: not stored, not said, its streamed words withdrawn. The
     * model is told so once, in a turn the transcript does not keep, and
     * answers again. A second answer that still reads nothing is delivered
     * with the run marked `unchecked`, which the surfaces draw as a quiet
     * line under it. `citesUnread` is precision-first; see grounding.ts.
     */
    const finalAnswer = toolUses.length === 0 && res.stopReason !== 'pause_turn' && res.stopReason !== 'max_tokens';
    if (finalAnswer && !read && resume === undefined && !waitingForOwner && (turnText !== '' || regrounded)) {
      if (regrounded) {
        // A retry that said nothing: the held-back answer goes out, flagged,
        // rather than an empty reply.
        if (turnText === '' && heldBack) {
          delivered = heldBack.content;
          turnText = heldBack.text;
        }
        if (!unchecked) {
          unchecked = true;
          await appendEvent(pool, 'run.grounding', { stage: 'unchecked', agentId: agent.id, ...(opts.runId ? { runId: opts.runId } : {}) }, conversationId);
        }
      } else {
        // What the agent legitimately carries counts as held too: its own
        // prompt, its memory notes, the platform context it was given.
        const known = [knownText(messages.slice(0, -1)), agent.systemPrompt, memory, platformContext?.prompt ?? ''].join('\n');
        if (citesUnread(turnText, known)) {
          regrounded = true;
          // One retry per turn: a language rewrite that cites unread sources
          // is delivered flagged, not sent back a second time.
          const budgetLeft = !relanguaged && turns - exemptTurns < agent.maxTurns && turns < agent.maxTurns + MAX_EXEMPT_TURNS;
          await appendEvent(pool, 'run.grounding', {
            stage: budgetLeft ? 'retried' : 'unchecked',
            agentId: agent.id,
            sources: citationSignals(turnText, known).sources.slice(0, 8),
            ...(opts.runId ? { runId: opts.runId } : {}),
          }, conversationId);
          if (budgetLeft) {
            heldBack = { content: assistantContent, text: turnText };
            try { opts.onRetract?.(); } catch { /* a surface's drawing never decides a run */ }
            messages.push({ role: 'user', content: [{ type: 'text', text: GROUNDING_RETRY_TEXT }] });
            continue;
          }
          unchecked = true;
        }
      }
    }

    /*
     * The reply-language guard. A final answer whose language is clearly one
     * of six, and matches neither the owner's message (when that can be
     * told) nor their profile language, is held back the way the grounding
     * guard holds one back: not stored, not said, its streamed words
     * withdrawn. The model is told "Answer in <language>." once, in a turn
     * the transcript does not keep, and whatever it answers is delivered.
     * Only the run the owner reads: a delegate's answer is quoted into its
     * caller's, and a decided approval coming back carries no owner message.
     * `offLanguage` is precision-first; see language.ts.
     */
    if (finalAnswer && resume === undefined && (ctx.delegationDepth ?? 0) === 0 && !regrounded) {
      if (relanguaged) {
        // A rewrite that said nothing: the held-back answer goes out.
        if (turnText === '' && heldBack) {
          delivered = heldBack.content;
          turnText = heldBack.text;
        }
      } else if (turnText !== '') {
        const off = offLanguage(turnText, opts.ownerText ?? userMessage, platformContext?.language, ownerWords(messages.slice(0, -1)));
        if (off) {
          relanguaged = true;
          const budgetLeft = turns - exemptTurns < agent.maxTurns && turns < agent.maxTurns + MAX_EXEMPT_TURNS;
          await appendEvent(pool, 'run.language', {
            stage: budgetLeft ? 'retried' : 'kept',
            agentId: agent.id,
            reply: off.reply,
            target: off.target,
            ...(opts.runId ? { runId: opts.runId } : {}),
          }, conversationId);
          if (budgetLeft) {
            heldBack = { content: delivered, text: turnText };
            try { opts.onRetract?.(); } catch { /* a surface's drawing never decides a run */ }
            messages.push({ role: 'user', content: [{ type: 'text', text: languageRetryText(off.target) }] });
            continue;
          }
        }
      }
    }

    await persistMessage(pool, conversationId, 'assistant', persistable(delivered), opts.transcript?.speaker);
    if (turnText) {
      spoken.push({ text: turnText, beforeToolCall: toolUses.length > 0 });
      await opts.onText?.(turnText);
    }

    // Not an ending: the API stopped a long server-tool turn part-way and wants
    // the same turn continued. No user message, no tool results — the assistant
    // content is already back on `messages`, provider blocks and all.
    if (res.stopReason === 'pause_turn') continue;

    // A turn the length limit cut in the middle of a tool call is not an
    // ending: the cut call is answered with an error below, and the model gets
    // the next turn to react. `maxTurns` still bounds a model that keeps doing
    // it. A turn cut in the middle of prose still stops here.
    const cutOff = res.stopReason === 'max_tokens' && toolUses.some((call) => call.truncated === true);
    if (!cutOff && (res.stopReason !== 'tool_use' || toolUses.length === 0)) {
      stopped = res.stopReason === 'max_tokens' ? 'max_tokens' : 'end_turn';
      break;
    }

    const results: ContentBlock[] = [];
    const images: ContentBlock[] = [];
    /** A picture a tool made that this model cannot be shown: said once, after the results. */
    let unseen: ContentBlock | null = null;
    /** Files the tools of this turn saved, recorded with the results they came in. */
    const produced: ArtifactUse[] = [];
    let skipReason: string | undefined;
    for (const call of toolUses) {
      if (call.truncated === true) {
        // Never dispatched: its arguments are a prefix of what the model meant.
        // Drawn and recorded as a failed call so no surface waits on it.
        try {
          opts.onToolCall?.(call.name, call.input);
          opts.onToolResult?.(call.name, { ok: false, error: CUT_OFF_CALL_TEXT });
        } catch { /* a surface's drawing never decides a run */ }
        results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: CUT_OFF_CALL_TEXT });
        await appendEvent(pool, 'tool.result', { name: call.name, ok: false, reason: 'cut-off' }, conversationId);
        continue;
      }
      if (ctx.signal?.aborted || waitingForOwner || skipReason || pendingActionId) {
        results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true,
          content: `not-executed: ${ctx.signal?.aborted ? 'the owner cancelled this run' : waitingForOwner ? 'waiting for the owner to answer the question; finish your reply and do not call more tools' : skipReason ?? 'waiting for owner approval'}` });
        continue;
      }
      opts.onToolCall?.(call.name, call.input);
      // The job and the tier ride on the record: a run cut short by a restart
      // is requeued only when none of its calls could have had an effect
      // (core's `interruptLeases` reads these fields, and `sideEffect` for an
      // auto tool that still reaches outside the run).
      await appendEvent(
        pool,
        'tool.called',
        {
          name: call.name,
          input: call.input,
          tier: lookBy && call.name === LOOK_TOOL ? 'auto' : registry.tierOf(call.name) ?? 'per-call',
          ...(registry.hasSideEffect(call.name) ? { sideEffect: true } : {}),
          ...(ctx.jobId ? { jobId: ctx.jobId } : {}),
        },
        conversationId,
      );

      // Tool definitions constrain the model's vocabulary, not its authority.
      // Recheck every returned call, including calls to installed but hidden tools.
      const outcome = ctx.signal?.aborted
        ? { ok: false as const, reason: 'cancelled' as const, message: 'Cancelled before dispatch; no action was taken.' }
        : lookBy && call.name === LOOK_TOOL
        ? await look(call.input)
        : allowedTools.has(call.name)
        ? await registry.invoke(call.name, call.input, {
            ...toolCtx,
            toolUseId: call.id,
            // Where this call stands, derived from what the model was shown:
            // the history, this run's turns, and the results of the calls
            // before this one in the same turn. Lazy — only a tool that
            // records provenance pays for the scan.
            provenance: () => {
              const seen = [...messages, { role: 'user' as const, content: results }];
              const untrusted = collectUntrusted(seen, (name) => registry.untrustedKind(name));
              return {
                runId: opts.runId ?? ctx.jobId ?? null,
                turn: ownerTurn(seen),
                step: turns,
                sources: untrusted.sources,
                texts: untrusted.texts,
              };
            },
          })
        : { ok: false as const, reason: registry.has(call.name) ? 'tool-not-granted' as const : 'unknown-tool' as const,
            message: `tool ${call.name} is not granted to this run` };
      // What the step did, for a surface that draws it. Presentation only:
      // an approval-required outcome is not a result — nothing happened yet —
      // and a listener that throws must never cost the owner their turn.
      if (outcome.ok || outcome.reason !== 'approval-required') {
        try {
          opts.onToolResult?.(call.name, outcome.ok
            ? { ok: true, output: outcome.output }
            : { ok: false, error: outcome.message });
        } catch { /* a surface's drawing never decides a run */ }
      }
      if (outcome.ok) {
        // Something came back: from here on the run has read (the guard).
        read = true;
        if (registry.waitsForOwner(call.name, outcome.output)) waitingForOwner = true;
        // A tool that declares it saves files, and names them in its output,
        // has each one recorded as produced here by this agent — with the
        // result row, in one statement. A tool that merely returns files does not.
        if (registry.lookup(call.name)?.producesArtifacts) {
          const by = producedBy(call.name, outcome.output, agent.id);
          for (const id of producedArtifactIds(outcome.output)) produced.push({ artifactId: id, kind: 'produced', agentId: by });
        }
        // The tool finished, but it left the run waiting on a decision the
        // owner has to make elsewhere: nothing more is dispatched this turn,
        // and the run ends resumable on that action.
        if (suspendedBy !== undefined && pendingActionId === undefined) {
          pendingActionId = suspendedBy;
          opts.onApprovalRequired?.(suspendedBy, 'a colleague is waiting for the owner');
        }
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          // `look` answers in its own fenced words, not as JSON.
          content: lookBy && call.name === LOOK_TOOL && typeof outcome.output === 'string' ? outcome.output : JSON.stringify(outcome.output ?? null),
        });
        await appendEvent(
          pool,
          'tool.result',
          { name: call.name, ok: true },
          conversationId,
        );
        if (!ctx.signal?.aborted) {
          try {
            const picture = await registry.image(call.name, outcome.output, toolCtx);
            if (picture && capabilities.multimodalImage && !imagesRefused) {
              const block: ContentBlock = { type: 'image', ...picture };
              if (call.name === DELEGATE_TOOL_NAME) pictures.add(block);
              images.push(block);
            } else if (picture) {
              // The tool said a picture follows; this model is told why none does.
              unseen = { type: 'text', text: IMAGE_NOT_SENT_TEXT };
            }
          } catch { /* Observation loss must never turn a completed action into a retry. */ }
        }
      } else if (outcome.reason === 'approval-required') {
        // Not a refusal: the call was recorded as an action and the owner has
        // been asked. The tool_use is answered so the transcript stays valid,
        // and it is answered *without* `is_error` — nothing went wrong.
        //
        // Every remaining call in this turn is still answered (the API requires
        // one result per tool_use), and the run then stops: it is resumable
        // from durable state alone, with no worker and no transaction held.
        if (pendingActionId === undefined) pendingActionId = outcome.actionId;
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: awaitingApprovalText(outcome.actionId),
        });
        opts.onApprovalRequired?.(outcome.actionId, outcome.preview);
        await appendEvent(
          pool,
          'tool.result',
          {
            name: call.name,
            ok: false,
            reason: outcome.reason,
            actionId: outcome.actionId,
          },
          conversationId,
        );
      } else {
        if (registry.isSequential(call.name)) skipReason = 'an earlier sequential action failed; observe before continuing, never blindly retry a submission';
        // The model gets to see refusals, verbatim reason included.
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: `${outcome.reason}: ${outcome.message}`,
          is_error: true,
        });
        await appendEvent(
          pool,
          'tool.result',
          { name: call.name, ok: false, reason: outcome.reason },
          conversationId,
        );
      }
    }

    /*
     * The one place the owner can get a word in.
     *
     * Every tool call of this turn has been dispatched and answered, and the
     * next model step has not been built yet: a correction taken here reaches
     * the model *before* it decides what to do next, and it cannot arrive
     * halfway through an effect.
     *
     * It goes into *this* turn — the tool-results turn, after the results —
     * and not into a turn of its own. Two reasons, and both are fatal
     * otherwise: a user turn between a `tool_use` and its `tool_result` makes
     * the stored transcript unreplayable, and two user messages in a row make
     * the very next request invalid on the wire.
     *
     * Nothing is taken when this turn is the last one allowed, or when the
     * run is stopping on an approval: there is no model step left to show it
     * to, and a line nobody will see must stay queued for the next turn.
     */
    // A turn spent only on tools with their own budget (browser.act: 200
    // steps and an hour, renewed by the owner) does not spend the run's
    // maxTurns; the browser's budget is the ceiling. Capped all the same.
    if (toolUses.length > 0 && toolUses.every((call) => registry.hasOwnBudget(call.name))) exemptTurns++;
    const lastTurn = turns - exemptTurns >= agent.maxTurns || turns >= agent.maxTurns + MAX_EXEMPT_TURNS || pendingActionId !== undefined || ctx.signal?.aborted === true;
    const leased = lastTurn ? [] : ((await opts.interjections?.lease()) ?? [])
      .filter((item) => item.text.trim() !== '' || (item.attachments?.length ?? 0) > 0);
    // What the model is shown, and what the transcript keeps: the framing is
    // for the model — the record holds the owner's own words.
    const said = leased.map((item) => item.text).filter((text) => text.trim() !== '');
    // Files that came with them: references in the record, the bytes (or the
    // note, for what a model cannot look at) in what is sent. Never capped
    // into a failure here — each file was accepted when it was uploaded, and
    // a run must not die between two tool calls over one; an oversize one
    // goes as a placeholder, the way a replayed one does.
    const leasedRefs = toArtifactRefBlocks(leased.flatMap((item) => item.attachments ?? []));
    // An image sent mid-run may be looked at too.
    viewableImages([{ content: leasedRefs }], viewable);
    // A model that cannot see, or has turned images down this run, reads them as text.
    const leasedReads = !capabilities.multimodalImage || imagesRefused ? reads : undefined;
    const sentRefs = leasedRefs.length === 0 ? [] : degradeContent(await hydrateContent(leasedRefs, opts.loadArtifact, leasedReads ? { reads: leasedReads } : {}), capabilities);
    await reportReads();
    const spokenBlocks: ContentBlock[] = [
      ...(said.length === 0 ? [] : [{ type: 'text' as const, text: interjectionText(said) }]),
      ...sentRefs,
    ];
    const storedBlocks: ContentBlock[] = [
      ...(said.length === 0 ? [] : [{ type: 'text' as const, text: said.map((text) => text.trim()).join('\n\n') }]),
      ...leasedRefs,
    ];
    const uploaded: ArtifactUse[] = leased.flatMap((item) => item.attachments ?? [])
      .map((a) => ({ artifactId: a.artifactId, kind: 'uploaded' as const, agentId: null }));

    messages.push({ role: 'user', content: [...results, ...spokenBlocks] });
    const turnMessageId = await persistMessage(
      pool, conversationId, 'user', [...results, ...storedBlocks], opts.transcript?.speaker, [...produced, ...uploaded],
    );
    if (leased.length > 0) {
      inFlight = leased;
      inFlightMessageId = turnMessageId;
      await appendEvent(
        pool,
        'run.interjected',
        { count: leased.length, ...(opts.runId ? { runId: opts.runId } : {}) },
        conversationId,
      );
    }
    // Ephemeral observations: only the latest picture is sent, never base64 in
    // durable transcripts or stale screenshots repeated on every later turn.
    for (const message of messages) message.content = message.content.filter((b) => !ephemeralImages.has(b));
    if (images.length > 0) {
      const latest = images[images.length - 1]!;
      ephemeralImages.add(latest);
      messages[messages.length - 1]!.content = [...results, ...spokenBlocks, latest];
    }
    if (unseen) messages[messages.length - 1]!.content.push(unseen);
    ctx.signal?.throwIfAborted();

    if (pendingActionId !== undefined) {
      stopped = 'awaiting-approval';
      break;
    }
  }
  } catch (err) {
    // However this run ended, nothing it was holding is lost: it goes back to
    // the queue, and the surface sends it as the next turn.
    await letGo();
    throw err;
  }
  await letGo();

  /*
   * A run that ran out of budget says so, in the chat, in its own words.
   *
   * Before this, `stopped: 'max_turns'` was a line in the event log and
   * nothing else: the loop ended after the last tool result, the transcript's
   * final message was a tool result nobody reads, and the owner watched an
   * agent go quiet mid-task with no way to tell a finished job from an
   * abandoned one. `max_tokens` is the same silence for a different reason.
   *
   * So the loop writes one last assistant message itself — no model call, no
   * cost, no chance of the model deciding not to mention it. It is an ordinary
   * `text` block in `core.messages`, which means every surface already carries
   * it: it is in `result.text` through `spoken`, it reaches a streaming
   * surface through `onText`, and a reloaded transcript still has it. The web
   * chat draws its marker from `run.finished`, which carries `noticed` — the
   * fact that this sentence was actually said — beside `stopped` and `turns`.
   *
   * Three runs stay silent:
   *
   *  - one the owner is not talking to — see `budgetNotice`;
   *  - one the owner cancelled. They stopped it; being told it stopped is not
   *    news, and the surface records the run as cancelled. The signal is
   *    re-read here rather than trusted from the top of the loop, because the
   *    owner can hit Stop while the last tool result is being written;
   *  - one whose write failed. `result.text` still carries the sentence, so
   *    the surfaces that send a run's answer still say it, and the run is
   *    still recorded as finished — `run.finished` is what every surface reads
   *    to stop drawing a spinner. `noticed` is then false, and the web chat
   *    draws no marker for a message that is not there.
   */
  let noticed = false;
  if (budgetNotice && ctx.signal?.aborted !== true && (stopped === 'max_turns' || stopped === 'max_tokens')) {
    const notice = stopped === 'max_turns' ? maxTurnsNotice(agent.maxTurns) : MAX_TOKENS_NOTICE;
    spoken.push({ text: notice, beforeToolCall: false });
    try {
      await persistMessage(pool, conversationId, 'assistant', [{ type: 'text', text: notice }], opts.transcript?.speaker);
      noticed = true;
      await opts.onText?.(notice);
    } catch {
      // Deliberately swallowed: see above.
    }
  }

  await appendEvent(
    pool,
    'run.finished',
    {
      turns,
      stopped,
      // Whether this run said so in the transcript. A budget stop that stayed
      // silent — a delegate, a room member, a cancelled run, a lost write —
      // is still a budget stop on the record, but there is no message under
      // which a surface could honestly draw a marker.
      noticed,
      usage,
      provider: snapshot.provider,
      model: snapshot.model,
      servedModel: snapshot.servedModel ?? null,
      ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}),
      credentialKind: snapshot.credentialKind,
      // The profile's *id*, not the profile: the event log records where the
      // run came from, and the capability facts are already in the prompt.
      ...(opts.surface ? { surface: opts.surface.id } : {}),
      ...(opts.runId ? { runId: opts.runId } : {}),
      ...(pendingActionId ? { actionId: pendingActionId } : {}),
      // Delivered from memory after the grounding guard asked for a check.
      ...(unchecked ? { unchecked: true } : {}),
    },
    conversationId,
  );

  return {
    text: joinSpoken(spoken),
    turns,
    stopped,
    usage,
    snapshot,
    ...(pendingActionId ? { pendingActionId } : {}),
    ...(unchecked ? { unchecked: true } : {}),
  };
}

/**
 * The owner's last few messages, for the reply-language guard: an owner who
 * said "answer in Spanish from now on" a turn ago still meant it.
 */
function ownerWords(messages: readonly NeutralMessage[]): string {
  const said: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = message.content.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n');
    if (text.trim() !== '') said.push(text);
  }
  return said.slice(-6).join('\n');
}

/**
 * Everything the conversation held before an answer, as one string, for the
 * grounding guard: a source the owner named, or a tool returned earlier, is
 * not one the answer invented.
 */
function knownText(messages: readonly NeutralMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text);
      else if (block.type === 'tool_result') parts.push(typeof block.content === 'string' ? block.content : JSON.stringify(block.content));
      else if (block.type === 'tool_use') parts.push(JSON.stringify(block.input));
    }
  }
  return parts.join('\n');
}
