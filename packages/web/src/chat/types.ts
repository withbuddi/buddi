/**
 * The chat API's shapes, exactly as `packages/gateway/src/web/chat.ts` returns
 * them. Written down here so a change on either side is a type error rather
 * than an empty panel.
 */
import type { TokenUsage } from '../format';

/**
 * Why an agent is listed but cannot run: a plugin it was granted is absent,
 * or its file claims an id the installation reserves (`owner`, `room`).
 */
export interface AgentHoldBack {
  reason: 'missing-plugin' | 'reserved-id';
  /** The tool families nothing here provides, in declaration order. */
  families: string[];
  /** One sentence, the server's own words, printed verbatim. */
  message: string;
}

export interface ChatAgent {
  id: string;
  handle: string;
  name: string;
  description: string;
  available: boolean;
  unavailableReason?: string;
  /**
   * Set when a tool family the agent was granted comes from a plugin this
   * installation does not have. Greyed exactly like an agent with no account;
   * the door it links to is Settings → Plugins rather than Model accounts.
   */
  heldBack?: AgentHoldBack;
  roles: string[];
  /** The tools this agent is granted, resolved — what its canvas can draw. */
  tools?: string[];
  provider: string;
  model: string;
  /**
   * Which end of the rail this agent is pinned to, or null for the ordinary
   * colleagues in between. The server resolves it from roles, so the page
   * anchors the front desk and the maker without learning either one's name.
   */
  anchor?: 'top' | 'bottom' | null;
  /**
   * The agent's own opening, from its file: one sentence about what it does,
   * and up to three example requests. A starter may carry `{{default}}`,
   * which the page resolves to the default agent's name.
   */
  intro?: string;
  starters?: string[];
  /** Reasoning before the answer: on, off, or null for the model's default. */
  thinking?: 'on' | 'off' | null;
  /** The face to draw, when the agent file names one. */
  avatar?: { kind: 'emoji'; value: string } | { kind: 'image'; url: string };
  /** `#rrggbb`, the agent's own colour. */
  accent?: string;
  /** The picture the owner uploaded, drawn instead of `avatar` when present. */
  picture?: string;
}

export interface AgentsResponse {
  agents: ChatAgent[];
  defaultAgentId: string;
  /** What the installed plugins add to the composer's `/` menu. Absent from an older gateway. */
  commands?: PluginCommandView[];
}

/** One plugin's command in the composer's `/` menu. */
export interface PluginCommandView {
  plugin: string;
  name: string;
  description: string;
  args?: string;
}

export type ChatBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result'; toolUseId: string; name: string; ok: boolean; output: unknown; error?: unknown; approval?: { id: string; state: string };
      /** A delegation whose colleague is paused on the owner, or carrying on after a decision. */
      delegation?: { state: 'waiting'; approvalId: string | null };
      /** The library files this call made or opened: each version, its file, and whether either was deleted since. */
      files?: Array<{ artifactId: string; fileId: string; version: number; filename: string | null; mime: string; deleted: boolean; fileDeleted: boolean }>;
      /** The call read a library file without making one: no tab. */
      readsFile?: true;
      /** The result is the file itself (a document write, an open), not a command that left files. */
      fileResult?: true;
      /** A document tool's call that saved no file — the agent checking its own work: no tab, the row is all. */
      rowOnly?: true;
    }
  | {
      type: 'attachment'; artifactId: string; fileId?: string; filename: string | null; mime: string; kind: string; sizeBytes: number | null;
      /** The model could not see this image and was sent the text a reader found in it: the reader's engine. */
      readAs?: string;
      /** And a describer's one-line caption of it: the describer ("gemma4:12b"). */
      describedBy?: string;
      /** The plain line under the image: "described by gemma4:12b (Ollama, on this Mac) · text by PaddleOCR". */
      source?: string;
    }
  | { type: 'thinking'; text: string }
  /** A gated action the owner decided, come back into the thread as its result. */
  | { type: 'approval_result'; actionId: string; name: string; state: string; output: unknown };

export interface ChatMessage {
  id: string;
  role: string;
  at: string;
  blocks: ChatBlock[];
  /**
   * Who spoke, in a group: 'owner', an agent id, or 'room' — and
   * 'approval:resume' on the turn that carries a decided action's result,
   * which is nobody speaking at all.
   */
  speaker?: string;
  /** The owner's standing reaction on this message, given on Telegram. */
  feedback?: MessageFeedback;
}

/** A reaction the owner left on an agent's message elsewhere (docs/telegram.md, "Reactions"). */
export interface MessageFeedback {
  value: 'up' | 'down' | 'neutral';
  emoji: string;
  source: string;
  /** Their answer to "What was off?", on a 👎. */
  note?: string;
}

/**
 * How the server stamps a turn the owner started by taking an offer:
 * `offer:<label>`. The message itself carries the prompt the agent wrote — the
 * words the model was given — and the label is what the owner clicked.
 */
export const OFFER_TURN_SPEAKER_PREFIX = 'offer:';

/**
 * How the server stamps a turn the owner typed while the agent was working.
 *
 * It is their turn like any other — it just did not start the run it went
 * into. The thread says so in three words rather than leaving a question that
 * arrived halfway through looking like the one that opened the turn.
 */
export const OWNER_INTERJECTION_SPEAKER = 'owner:interjection';

/** Was this turn added while the agent was already working? */
export function addedWhileWorking(speaker: string | null | undefined): boolean {
  return speaker === OWNER_INTERJECTION_SPEAKER;
}

/** The chip's label behind such a stamp, or null for an ordinary turn. */
export function offerTurnLabel(speaker: string | null | undefined): string | null {
  if (typeof speaker !== 'string' || !speaker.startsWith(OFFER_TURN_SPEAKER_PREFIX)) return null;
  const label = speaker.slice(OFFER_TURN_SPEAKER_PREFIX.length).trim();
  return label === '' ? null : label;
}

/**
 * How the server stamps a turn whose words were an agent-only brief (Alerts'
 * Ask): `brief:<label>`. The server already replaced its words with the
 * label; there is nothing behind it to show.
 */
export const BRIEF_TURN_SPEAKER_PREFIX = 'brief:';

/** The label behind a brief turn's stamp, or null for any other turn. */
export function briefTurnLabel(speaker: string | null | undefined): string | null {
  if (typeof speaker !== 'string' || !speaker.startsWith(BRIEF_TURN_SPEAKER_PREFIX)) return null;
  const label = speaker.slice(BRIEF_TURN_SPEAKER_PREFIX.length).trim();
  return label === '' ? null : label;
}

/**
 * A thread stamp (`stamp:<line>`): a turn that carried an outcome to the agent
 * — an agent's sign-in card answered, "Filled username and password on
 * wikipedia.org" — drawn as that one quiet line, never as a bubble.
 */
export const STAMP_TURN_SPEAKER_PREFIX = 'stamp:';

export function stampTurnLabel(speaker: string | null | undefined): string | null {
  if (typeof speaker !== 'string' || !speaker.startsWith(STAMP_TURN_SPEAKER_PREFIX)) return null;
  const line = speaker.slice(STAMP_TURN_SPEAKER_PREFIX.length).trim();
  return line === '' ? null : line;
}

/** A group of agents that share one conversation (docs/groups.md). */
export interface GroupView {
  id: string;
  name: string;
  coordinator: string;
  members: string[];
  contextCapChars: number;
  createdAt: string;
}

/**
 * One action the last turn offered: a label to click and the sentence it will
 * ask. The same `core.offers` row Telegram draws as a button.
 */
export interface ChatOffer {
  id: string;
  label: string;
  prompt: string;
  expiresAt: string;
  /**
   * The front desk's handoff: `install` opens that catalogue agent's install
   * sheet; `maker` moves the request to the maker in a new conversation.
   */
  handoff?: { kind: 'install'; package: string; title: string } | { kind: 'maker'; agentId: string };
}

export interface ChatQuestionOption {
  id: string;
  label: string;
  hint: string | null;
  recommended: boolean;
}

export interface ChatQuestion {
  id: string;
  question: string;
  options: ChatQuestionOption[];
  allowOther: boolean;
  expiresAt: string;
  /** An agent's `secret.request` card: the site and the labels it saw, never a value. */
  request?: SecretRequestCard | null;
}

/** One field a sign-in card asks for (core's `SecretRequestField`). */
export interface SecretRequestField {
  label: string;
  kind: 'username' | 'password' | 'totp' | 'other';
  ref?: string;
  /** "Scout asked for something that looks like a card number; buddi keeps it only on wikipedia.org". */
  warning?: string;
}

/** An agent's sign-in card (core's `SecretRequestCard`). */
export interface SecretRequestCard {
  kind: 'secret.request';
  site: string;
  origins: string[];
  page?: { url: string; title?: string };
  fields: SecretRequestField[];
  reason?: string;
  agentName?: string;
  warnings?: string[];
  /** The browser's other choices that still apply ("Use my Chrome"): secondary actions, answered as question options. */
  choices?: string[];
  /** The browser's own card stays; this opens in place from its "Save a login for next time". */
  expand?: boolean;
}

/**
 * What would end this conversation, and how close it is — sent with the
 * transcript so the header can say "fresh" or "about to roll over" without the
 * page hard-coding limits the server owns.
 */
export interface ChatLifetime {
  messages: number;
  lastActivityAt: string | null;
  chars: number;
  /** Null when this agent's chats never roll over for idleness. */
  idleTimeoutMs: number | null;
  maxChars: number;
}

export interface ChatConversation {
  conversationId: string;
  agentId: string;
  /** Set when this conversation belongs to a group. */
  groupId?: string;
  /** When the conversation row was created. */
  startedAt?: string;
  lifetime?: ChatLifetime;
  messages: ChatMessage[];
  /** Still on the table in this conversation. Usually empty. */
  offers?: ChatOffer[];
  /** A durable input request. It supplies information and never grants permission. */
  question?: ChatQuestion | null;
  /**
   * What a browser session in the *previous* conversation learned — the task,
   * the pages it visited and the agent's last words — written into this one
   * when the rollover created it. Drawn as a grey note above the transcript,
   * never as a bubble: nobody in this conversation said it.
   */
  carriedOver?: string;
  /**
   * Every run this conversation has had, open ones included: a run with no
   * `finishedAt` is still going. What the server already sends
   * (`packages/gateway/src/web/chat.ts`), written down here because first run
   * reads it to tell "slow" from "never".
   */
  runs?: ChatRun[];
  /**
   * Approvals waiting anywhere under this conversation's delegations. The
   * same rows the colleague's own thread shows: deciding one here decides it.
   */
  delegatedApprovals?: DelegatedApproval[];
  /** Approvals buddi raised here outside any tool call (a reader's model download). */
  raisedApprovals?: RaisedApproval[];
}

/** An approval raised in this conversation by buddi itself, not by a call: no Canvas tab holds it. */
export interface RaisedApproval {
  approvalId: string;
  tool: string;
}

/** A colleague's approval, shown where the owner is. */
export interface DelegatedApproval {
  approvalId: string;
  /** The `agent.delegate` call in this conversation the work went out through. */
  toolUseId: string | null;
  tool: string;
  /** Agent ids from the one that raised it up to the one this thread is with. */
  chain: string[];
}

/** One run of the agent in this conversation. */
export interface ChatRun {
  runId: string | null;
  surface: string | null;
  startedAt: string | null;
  /** Null while the run is alive. */
  finishedAt: string | null;
  turns: number | null;
  stopped: string | null;
  /**
   * The run said in the transcript that it had run out of budget. A budget
   * stop that stayed silent — a delegate, a room member, a cancelled run —
   * is still `stopped: 'max_turns'`, but there is no message under which to
   * draw the marker. Optional: an older server does not send it.
   */
  noticed?: boolean;
  /**
   * The answer was delivered from memory after the grounding guard asked the
   * agent to verify the sources it cited, and it read nothing. Optional: an
   * older server does not send it.
   */
  unchecked?: boolean;
  usage: TokenUsage;
  actionId: string | null;
  resumed: boolean;
}

export interface ConversationListItem {
  id: string;
  agentId?: string;
  createdAt?: string;
  startedAt?: string | null;
  lastMessageAt: string | null;
  opening?: string | null;
  preview?: string;
  messageCount: number;
}

export interface UploadedAttachment {
  artifactId: string;
  filename: string;
  mime: string;
  kind: string;
  sizeBytes: number;
}

/** The SSE event names the run stream emits. */
export type ChatEventName =
  | 'run.started'
  | 'tool.called'
  | 'tool.result'
  | 'message.appended'
  | 'awaiting-approval'
  | 'run.finished'
  // The owner reacted on Telegram to a message here: read the transcript again.
  | 'reaction'
  // The answer as it is written: a piece, a turn settling into the
  // transcript, or what was written before this page connected.
  | 'live'
  | 'live.settle'
  | 'live.snapshot'
  // The attention stream's only frame: "some agent's claim on you may have
  // changed, ask again". It carries no payload on purpose.
  | 'attention'
  // Also on the attention stream: a plugin was loaded live or toggled, so the
  // shell reads `/api/pages` again (the rail's plugin places, Settings tabs).
  | 'plugins-changed'
  // Also on the attention stream: one of a plugin's tools ran and worked
  // (`{ plugin }`), so an open page of that plugin asks its queries again.
  | 'pages.changed'
  // Every stream's last frame from a gateway about to close (a restart, a
  // stop): the shell draws "Restarting buddi" and reloads when it is back.
  | 'closing'
  | 'ping';

export interface ChatEvent {
  /** The stream id, echoed back as `Last-Event-ID` on a reconnect. */
  id: string | null;
  name: ChatEventName;
  data: Record<string, unknown>;
}
