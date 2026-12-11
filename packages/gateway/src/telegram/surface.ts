import { markdownToTelegramHtml } from './html.js';
/**
 * The Telegram surface (roadmap step 2).
 *
 * A surface authenticates the sender and translates presentation; it never
 * decides authorization and never creates a run for anyone but the owner.
 * Concretely:
 *
 *  - Identity is the *numeric* user id Telegram asserts. Usernames, forward
 *    headers and chat membership are never consulted. Only private chats.
 *  - Authorization is `resolveOwnerForSurface` in core. A refusal is recorded
 *    as a `surface.rejected` event and is never answered — an unknown sender
 *    learns nothing, not even that the bot is alive.
 *  - Offline contract: an update row is written to the dedup ledger *before*
 *    the polling offset advances, and an update id is processed at most once.
 *  - Runs are serialized per chat, so two quick messages cannot interleave in
 *    one conversation.
 */
import {
  DEFAULT_TIMEZONE,
  answerStillUseful,
  cancelReminder,
  getNotification,
  missionIdOfStillUsefulKey,
  getOnboarding,
  consumePairingCode,
  getActiveAgent,
  getOwnerDisplayName,
  listReminders,
  listSurfaceIdentitiesDetailed,
  localDateString,
  recordOfferJob,
  renderOffers,
  localDateTimeString,
  recordSurfaceUpdate,
  resolveOwnerForSurface,
  roleProblemMessage,
  setActiveAgent,
  setSurfaceCursor,
  takeOffer,
  getOffer,
  answerQuestion,
  getQuestion,
  TELEGRAM_SURFACE,
  touchSurfaceIdentity,
  presenceTouch,
  readFocusState,
  setFocus,
  type Offer,
  type Question,
  type Queryable,
  type RenderedOffers,
  type Reminder,
  idleRolloverMs,
} from '@buddi/core';
import type { Pool } from 'pg';
import { resumeParkedForQuestion } from '../missions/parked.js';
import { InterjectionQueue, createConversation, type InterjectionSource } from '@buddi/runtime';
import {
  MAX_CALLBACK_DATA_BYTES,
  MAX_MESSAGE_CHARS,
  type InlineKeyboardMarkup,
  type TelegramApi,
  type TelegramMessageReaction,
  type TelegramUpdate,
} from './api.js';
import {
  extractAttachment,
  filesText,
  formatBytes,
  getLastAttachment,
  gotAudioText,
  gotFileText,
  listChatAttachments,
  MAX_ATTACHMENT_BYTES,
  ATTACHMENT_RECENCY_MS,
  oversizeText,
  recordChatAttachment,
  referencesAttachment,
  type ArtifactRow,
  type ArtifactStore,
  type IncomingAttachment,
} from './attachments.js';
import {
  BROWSER_COMMAND_HELP,
  parseBrowserCommand,
  type BrowserCommandWord,
} from './browser-view.js';
import { isUnknownAgentError, type AgentCatalog, type CatalogAgent } from './types.js';
import { whereText } from './commands.js';
import {
  parseStillUsefulCallback,
  STILL_USEFUL_CALLBACK_PREFIX,
  stillUsefulOutcomeText,
} from './still-useful.js';
import { handleReaction, recordSentAnswer, takeFeedbackNote, type ReactionDeps } from './reactions.js';
import { focusSetText, focusStatusText, FOCUS_USAGE_TEXT, parseFocusArg } from './focus.js';
import {
  BURST_GAP_MS,
  StreamedAnswer,
  sendBurst,
  sendRunExtras,
  toPlainText,
  type CanvasView,
} from './outbound.js';
import { FIRST_RUN_SUFFIX, shouldStartFirstRun } from '../agents/first-run.js';
import {
  answerSpoken,
  applyVoiceArg,
  claimTextInsteadNote,
  getChatVoice,
  languageName,
  INSTALL_SPEECH_TEXT,
  MAX_SPOKEN_CHARS,
  MAX_VOICE_CAPTION_CHARS,
  NO_WORDS_TEXT,
  notHeardText,
  SET_UP_LISTENING_TEXT,
  setChatVoice,
  textInsteadText,
  VOICE_USAGE_TEXT,
  voiceSetText,
  voiceStatusText,
  voiceTurnText,
  type ChatVoice,
  type SpeechFailure,
  type SpeechHooks,
} from './voice.js';

export const SURFACE = 'telegram';

/** Proposal cards' callback prefix (`proposals.ts`); here so routing needs no import cycle. */
export const PROPOSAL_CALLBACK_PREFIX = 'prp';

/** `/missions` or `/goals` in a build that cannot read them. */
export const SCHEDULE_UNAVAILABLE_TEXT = 'I cannot read the schedule from here; it is on the dashboard.';
export const GOALS_UNAVAILABLE_TEXT = 'I cannot read the goals from here; they are on the dashboard.';

// Moved to `outbound.ts`, where every send lives; still importable from here.
export {
  BURST_GAP_MS,
  MAX_BURST_MESSAGES,
  TOOL_NAMESPACES,
  splitIntoMessages,
  stripToolNames,
  toPlainText,
} from './outbound.js';

/** The bubble posted when the agent that is working is not known by name. */
export const PLACEHOLDER_TEXT = '⏳ Working on it…';

/**
 * The name the bubble uses: the handle, capitalized — `ledger` → `Ledger`.
 *
 * The owner addresses agents by handle, so the progress line answers in the
 * same currency. The long `name` stays where there is room for it: the command
 * menu and `/agents`.
 */
export function handleLabel(handle?: string): string {
  const raw = (handle ?? '').trim().replace(/^@/, '');
  if (raw === '') return '';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** `⏳ Ledger is working…` — the owner sees *who* they are waiting on. */
export function placeholderText(agentLabel?: string): string {
  const name = (agentLabel ?? '').trim();
  return name === '' ? PLACEHOLDER_TEXT : `⏳ ${name} is working…`;
}

/** `⏳ Ledger is reading your file…` — a file run says what it is doing. */
export function readingText(agentLabel?: string): string {
  const name = (agentLabel ?? '').trim();
  return name === '' ? '⏳ Reading your file…' : `⏳ ${name} is reading your file…`;
}

/**
 * `/status` and `/recap` name a **capability**, never an agent. The surface asks
 * the catalog who claims the role, answers with that agent whichever one the
 * chat is currently talking to, and says plainly when nobody claims it.
 */
import type { EngagementHooks } from '../missions/engagement.js';
import { ROLE_MAKER, ROLE_OVERVIEW, ROLE_RECAP } from '../agents/roles.js';
import {
  capturedNote,
  MAX_CAPTURES,
  PendingQuestions,
  turnAskedOwner,
  type PendingQuestion,
} from '../surfaces/pending-question.js';
import { DECLINE_LABEL, outcomeTurnText } from '../surfaces/secret-request.js';
import { failedTurnReply } from '../surfaces/failure.js';
import {
  conversationForTurn,
  type TurnConversation,
} from '../surfaces/conversation-lifetime.js';

/** Telegram rate-limits edits; one per this window is plenty for a progress line. */
export const PROGRESS_EDIT_INTERVAL_MS = 1500;

/** `/files` never floods the chat: the tail of the history, newest first. */
export const FILES_LIMIT = 10;

/** Progress lines stay short — a long one is truncated with an ellipsis. */
export const PROGRESS_MAX_CHARS = 200;

/**
 * Tool name → what the owner sees while it runs. Presentation only, and only
 * for tools this installation happens to have: an unlisted name degrades to
 * its own words, so an install with other plugins loses nothing but polish.
 */
const TOOL_LABELS: Record<string, string> = {
  'finance.list_accounts': 'checking accounts',
  'finance.project_cashflow': 'projecting cash flow',
  'finance.summary': 'summarizing spending',
  'finance.list_liabilities': 'checking debts',
  'finance.spending_baseline': 'measuring typical spending',
};

/** Unknown tools degrade to their own name: `finance.list_txns` → `list txns`. */
export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name.replace(/^[a-z0-9-]+\./, '').replace(/_/g, ' ');
}

/** `⏳ Working… (checking accounts, projecting cash flow)`, capped in length. */
export function progressLine(labels: readonly string[], placeholder = PLACEHOLDER_TEXT): string {
  const line = labels.length === 0
    ? placeholder
    : `⏳ Working… (${labels.join(', ')})`;
  return line.length <= PROGRESS_MAX_CHARS
    ? line
    : `${line.slice(0, PROGRESS_MAX_CHARS - 1)}…`;
}

export const HELP = [
  'buddi on Telegram.',
  '',
  'Send a statement, a receipt photo or a CSV and tell me what to do with it.',
  'Send a voice note and I hear it, and answer with one, when the speech plugin is set up.',
  '',
  'Answers here are kept short, because you read them on a phone. Ask for more and you get more.',
  '',
  'Just write your question. Commands:',
  '/agents — list the agents you can talk to, and tap one to switch',
  '/use <handle> — switch to an agent, e.g. /use @ledger',
  '@handle … — ask that agent this one message without switching',
  '/whoami — which agent is active here',
  '/status — where you stand right now',
  '/recap — run the recap mission now',
  '/files — the last files you sent me',
  '/reminders — what the agents have put on the clock, with a button to cancel one',
  '/quiet [1d|1w|off] — stop proactive messages for a while (7 days by default)',
  '/focus [dnd|urgent] [1h|3h|until tomorrow|until off] — hold notifications for a while; /focus off ends it',
  '/approvals — anything waiting for your approval',
  '/missions — the next five scheduled missions',
  '/goals — each goal with its number and where it stands',
  '/where — the dashboard address, when your phone can reach it',
  '/voice [spoken|always|off] — answer with a voice when you send one (spoken), every time (always), or never (off)',
  '/voice [voice|both|text] — send the voice note alone, with the text, or text only',
  '/browser — where the screen stands; /browser stop, /browser resume, /browser release',
  '/host — host execution permissions and running commands',
  '/hoststop — interrupt all host commands',
  '/hostrevoke — revoke all host auto-permissions and interrupt commands',
  '/devices — the devices paired to this installation',
  '/new — make a new agent: the maker interviews you and writes the file',
  '/reset — start a fresh conversation with the active agent',
  '/id — your numeric user id and this chat id',
  '/help — this message',
].join('\n');

/**
 * First contact is a conversation, not a banner.
 *
 * There used to be a two-line orientation pasted above the first answer a
 * freshly paired chat ever got. It was one-way: it told the owner what buddi
 * was and then left them in front of a blank prompt, which is the moment most
 * installations are abandoned. It is replaced by the agent itself — when
 * onboarding is `pending`, the default agent is run with `FIRST_RUN_SUFFIX` and
 * conducts the interview in its own words, using the `owner.*` tools.
 *
 * What is left in code is only the *shape* of the delivery, which lives in
 * `outbound.ts` with every other send.
 */

/**
 * A file arrived in a build with no artifact store wired up. Not an error the
 * owner caused, and said as a fact about the installation rather than a stack.
 */
export const FILES_UNAVAILABLE_TEXT =
  'I can read files only when the artifact store is wired up, and it is not in this build. Paste the numbers instead and I can still help.';

/** Download or storage failed. The owner is told, and can simply resend. */
export const FILE_FAILED_TEXT =
  "I couldn't save that file — send it again and I'll retry.";

/** No approval machinery in this build: said as a fact, not as an error. */
export const APPROVALS_UNAVAILABLE_TEXT =
  'Approvals are not wired up in this build, so nothing can be waiting for one.';

/** `/use` with an id the catalog does not know. Never an error to the owner. */
export const UNKNOWN_AGENT_TEXT = 'Unknown agent. Send /agents to see the list.';

/** `/use` with no argument at all. */
export const USE_WITHOUT_ID_TEXT = 'Send /use <handle>, for example /use @ledger. Send /agents to see the list.';

/**
 * A message addressed to `@nobody`. The typo is quoted back rather than spelled
 * with an `@`: Telegram would render that as a link to a user who is not there.
 */
export function unknownHandleText(handle: string): string {
  return `No agent called "${handle}". Send /agents.`;
}

/** `@ledger` and nothing else: there is no question to route. */
export function emptyMentionText(handle: string): string {
  return `What would you like to ask ${handleLabel(handle) || handle}?`;
}

/* ------------------------------------------------------------------ *
 * Pairing by one-time code
 * ------------------------------------------------------------------ */

/*
 * `/start <code>` from an unpaired user is the *only* message this surface
 * answers without a paired identity behind it, and the exception is narrow on
 * purpose:
 *
 *  - Only a good code is answered. A wrong, spent or expired one gets silence,
 *    exactly like any other stranger — a reply would confirm the bot exists and
 *    turn the code space into something worth probing.
 *  - Five attempts per user id per hour. The code space is 32^8, so five tries
 *    an hour is not a brute force; it is a typo budget.
 *  - The code is claimed in core, atomically. The surface never reads a code and
 *    then decides.
 */

/** Attempts one user id may make in `PAIRING_WINDOW_MS`. A typo budget. */
export const PAIRING_MAX_ATTEMPTS = 5;

/** The rate-limit window for pairing attempts: one hour. */
export const PAIRING_WINDOW_MS = 60 * 60 * 1000;

/** How often a device's `last_seen_at` is written, at most: once per 5 minutes. */
export const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The code in `/start ABCD2345`, if there is one. `/start` alone is the plain
 * welcome and returns nothing. Telegram's `/start@thebot CODE` form is accepted
 * because Telegram itself sends it.
 */
export function parseStartCode(text: string): string | undefined {
  const m = /^\/start(?:@\S+)?[ \t]+(\S+)[ \t]*$/i.exec(text.trim());
  return m ? (m[1] as string) : undefined;
}

/**
 * The name a device is *called*: `@username` when Telegram reports one, else
 * the first name, else nothing.
 *
 * Cosmetic by construction. It is stored so `buddi telegram devices` lists a
 * name instead of a bare number, and it is never read by anything that decides
 * whether a message is the owner's — a username is not an identity.
 */
export function senderLabel(from?: { username?: string; first_name?: string }): string | null {
  const username = (from?.username ?? '').trim();
  if (username !== '') return `@${username.replace(/^@/, '')}`;
  const first = (from?.first_name ?? '').trim();
  return first === '' ? null : first;
}

/** The one sentence a successful pairing answers with. */
export function pairedText(ownerDisplayName: string): string {
  return `Paired. You're talking to buddi as ${ownerDisplayName}. Send /help.`;
}

/** Shown when the owner row carries no name of its own. */
export const OWNER_FALLBACK_NAME = 'the owner';

/** Nothing is paired at all — only reachable when the row was just deleted. */
export const NO_DEVICES_TEXT = 'No devices are paired.';

/** What a device looks like to `/devices`. Structural: core's row satisfies it. */
export interface DeviceLine {
  id: string;
  surface: string;
  externalUserId: string;
  label: string | null;
  pairedAt: Date | null;
  lastSeenAt: Date | null;
}

/**
 * `/devices` — every paired device, with the id needed to revoke one.
 *
 * Unpairing is deliberately *not* a chat command: a stolen phone is already in
 * a paired chat, and letting that chat unpair the others would hand it the
 * installation. Revocation stays on the machine that hosts buddi.
 */
export function devicesText(devices: readonly DeviceLine[], timezone: string): string {
  if (devices.length === 0) return NO_DEVICES_TEXT;
  const lines = devices.map((d) => {
    const name = d.label && d.label.trim() !== '' ? d.label : d.externalUserId;
    const paired = d.pairedAt ? localDateString(d.pairedAt, timezone) : 'unknown';
    const seen = d.lastSeenAt ? localDateString(d.lastSeenAt, timezone) : 'never';
    return `• ${name} (${d.surface}) — paired ${paired}, last seen ${seen}\n  ${d.id}`;
  });
  return [
    'Paired devices:',
    ...lines,
    '',
    'To unpair one, run this where buddi is installed: buddi telegram unpair <id>',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * @mentions
 * ------------------------------------------------------------------ */

/**
 * A message addressed to one agent: `@ledger can I afford a bike?`.
 *
 * Telegram itself may put its own mention first — tapping the bot in a group
 * list, or an autocompleted `@buddi_agent_bot` — so the bot's own username is
 * stripped before anything is parsed. It is a routing prefix, never part of the
 * question, and it is removed from the text the agent is given either way.
 */
export function stripBotMention(text: string, botUsername?: string): string {
  const bot = (botUsername ?? '').trim().replace(/^@/, '');
  if (bot === '') return text;
  const re = new RegExp(`^\\s*@${bot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b[:,]?\\s*`, 'i');
  return text.replace(re, '');
}

export interface Mention {
  /** The handle as typed, without the `@`. Resolution is the catalog's job. */
  handle: string;
  /** What is left of the message once the address is taken off the front. */
  rest: string;
}

/**
 * Parse a leading `@handle`, optionally followed by `:` or `,`.
 *
 * Only at the very start: `@ledger what now?` addresses an agent, `pay @ledger`
 * is a sentence. An email address or a handle glued to other text matches
 * nothing, so a message is never rerouted by accident.
 */
export function parseMention(text: string, botUsername?: string): Mention | undefined {
  const stripped = stripBotMention(text, botUsername).trimStart();
  const m = /^@([A-Za-z][A-Za-z0-9-]{1,19})\s*[:,]?[ \t]*([\s\S]*)$/.exec(stripped);
  if (!m) return undefined;
  return { handle: m[1] as string, rest: (m[2] as string).trim() };
}

/** `buddi-telegram` standalone has no scheduler wiring, and says so plainly. */
/**
 * `/quiet` in a build with no onboarding row to write to. Said as a fact about
 * the installation rather than as an error the owner caused.
 */
export const QUIET_UNAVAILABLE_TEXT =
  'There is nothing proactive running here yet, so there is nothing to quieten.';

export const RECAP_UNAVAILABLE_TEXT =
  'The recap runs from the scheduler, which is only wired up under `buddi serve`. Start buddi that way and /recap will work here.';

/** Nothing to run: the mission has never been registered. */
export const RECAP_NOT_REGISTERED_TEXT =
  'The recap mission is not registered yet. Register it with: buddi missions add-defaults';

/** No installed plugin suggests a recap mission at all. */
export const NO_RECAP_MISSION_TEXT =
  'No installed plugin suggests a recap mission, so there is nothing for me to run here.';

/**
 * Nobody claims the role a command needs. Not an error and not a dead
 * reference: a fact about this installation, plus the one line that fixes it.
 */
export function roleUnavailableText(role: string): string {
  return roleProblemMessage(role);
}

/**
 * `/new` with nobody to make anything.
 *
 * The command is keyed to the `maker` role, never to a file, so the honest
 * answer is a fact about this installation and the one thing that fixes it —
 * the maker buddi ships. One line, because a menu entry that cannot run should
 * cost the owner one sentence, not a page.
 */
export const NO_MAKER_TEXT =
  'No installed agent claims the "maker" role, so there is nobody here who makes agents — ' +
  'the one buddi ships is Agent Father (examples/agents/agent-father, @father); ' +
  'install or re-enable it and /new will work.';

/**
 * What `/new` says to the maker on the owner's behalf.
 *
 * The owner asked for a new agent by typing the command; making them then type
 * "I want a new agent" is asking twice. The maker's own persona takes it from
 * here — its first move is to ask what the agent is for.
 */
export const NEW_AGENT_OPENING = 'I want to make a new agent.';

/** `/new` opens with the standard line; `/new <text>` opens with what was typed. */
export function newAgentOpening(arg: string): string {
  const said = arg.trim();
  return said === '' ? NEW_AGENT_OPENING : said;
}

/**
 * The outcome of an inline mission run. `unknown-mission` is not an error: the
 * installation simply never registered it, and the owner is told how to.
 */
export type MissionOutcome =
  /** `conversationId`: where the run wrote its answer, so a reaction on it is filed. */
  | { ok: true; text: string; conversationId?: string }
  | { ok: false; reason: 'unknown-mission' };

/**
 * Run a mission now and hand its text back for this chat. Injected by `serve`,
 * which owns the executor the scheduler uses; absent in the standalone surface.
 */
export type RunMission = (
  missionId: string,
  chatId: string,
  onToolCall?: (name: string, input: unknown) => void,
) => Promise<MissionOutcome>;

/** One artifact handed to the model as a content block, not as prose. */
export interface RunAttachment {
  artifactId: string;
  mime: string;
  kind: string;
  filename?: string | null;
  sizeBytes?: number;
}

export interface RunRequest {
  resume?: import('@buddi/runtime').ApprovalResume;
  /**
   * Set only alongside `resume`, and only when the resume is the owner's own
   * decision on an approval: it is what gives the woken run an owner request
   * again (`approvalResumeContext`).
   */
  approval?: import('../surfaces/owner-request.js').ApprovalResumption;
  conversationId: string;
  chatId: string;
  text: string;
  /**
   * Files this turn carries — every one, viewable or not. The runtime shows
   * the model an image or a PDF and only names a CSV with its artifact id, so
   * the agent reaches it through a tool rather than pretending to have read it.
   */
  attachments?: RunAttachment[];
  /**
   * Load the history's files too, with no file on this turn: the turn after
   * an image reader was set up, whose earlier picture is read again.
   */
  historyFiles?: true;
  /**
   * The agent this turn belongs to — the chat's active one, except for a
   * role-addressed command (`/status`), which runs the role holder instead. The
   * surface resolves it; the caller never re-decides which agent runs.
   */
  agent: CatalogAgent;
  /**
   * Called by the runtime as each tool call is proposed. The surface uses it to
   * keep the placeholder bubble alive with a human progress line; it is purely
   * presentational and must never affect the run.
   */
  onToolCall?: (name: string, input: unknown) => void;
  /**
   * An extra instruction for this one turn, appended to the surface's own
   * presentation hint. The first run is the only thing that sets it: the agent
   * is told to conduct the interview, and nothing about the *content* of that
   * interview is decided here.
   */
  systemSuffix?: string;
  /**
   * The answer as the model writes it, piece by piece. The surface streams it
   * into the placeholder; purely presentational, like `onToolCall`, and the
   * run's returned text is still the answer that lands last.
   */
  onTextDelta?: (text: string) => void;
  /** The text streamed so far is withdrawn; the answer starts again. */
  onTextRetract?: () => void;
  /**
   * Where this run hears about a message the owner sends while it works. The
   * runtime drains it between tool calls; a runner that ignores it simply
   * answers the first message, which is what this surface did before.
   */
  interjections?: InterjectionSource;
  /**
   * This turn's answer will be read aloud as a voice note: the surface
   * profile carries the `spoken` fact for this one run, so the agent writes
   * for the ear.
   */
  spoken?: boolean;
  /**
   * The language the owner's voice note was in, by name ("French"), when it
   * was detected: the surface profile names it for this one run, so the
   * agent answers in it.
   */
  spokenLanguage?: string;
}

/**
 * What a turn produced.
 *
 * A bare string is still accepted and means "the text, and nothing declared":
 * a runner that knows nothing about `conversation.ask` keeps working, and the
 * surface falls back to reading the prose.
 */
export interface RunReply {
  text: string;
  /**
   * The run called `conversation.ask`: it ended by asking the owner something.
   * `false` is not a denial — it only means nothing was declared — so the
   * surface still applies its text rule (see `turnAskedOwner`).
   */
  askedOwner?: boolean;
  /**
   * What the turn offered the owner to do next, already stored in `core.offers`
   * by the runner — ids and all, because a button is bound to a row.
   *
   * Almost always absent: a turn that ends at nothing to decide offers nothing,
   * and the message the owner gets is exactly what it was before any of this
   * existed. When present, `renderOffers` decides what happens to them, from
   * Telegram's declared profile and not from its name.
   */
  offers?: readonly Offer[];
  /** A durable question whose options this surface may draw as buttons. */
  question?: Question;
  /**
   * The artifact ids of the files this turn saved — the same list the
   * dashboard shows under the answer. Sent after the text.
   */
  artifacts?: readonly string[];
  /** Recordings a tool's result leads with (host API 1.33): sent before the text. */
  leadingAudio?: readonly string[];
  /** A leading photo already sent (host API 1.33): the answer follows in a new message. */
  leadingPhotoSent?: boolean;
  /** What the turn left on the canvas, if it drew anything. */
  canvas?: CanvasView;
  /**
   * The run stopped because it spent its steps per reply (`stopped:
   * 'max_turns'`). The answer then carries a Continue button.
   */
  budgetStopped?: boolean;
}

type RenderedTurn = RenderedOffers & {
  question?: Question;
  artifacts?: readonly string[];
  /** Recordings a tool's result leads with (host API 1.33): sent before the text. */
  leadingAudio?: readonly string[];
  /** A leading photo already sent (host API 1.33): the answer follows in a new message. */
  leadingPhotoSent?: boolean;
  canvas?: CanvasView;
  /** The agent whose run spent its step budget: the answer offers Continue. */
  continueAgentId?: string;
};

/** The extras a reply carries past its text, copied onto the drawn turn. */
function extrasOf(produced: string | RunReply, agentId?: string): Pick<RenderedTurn, 'artifacts' | 'leadingAudio' | 'leadingPhotoSent' | 'canvas' | 'continueAgentId'> {
  if (typeof produced === 'string') return {};
  return {
    ...(produced.artifacts && produced.artifacts.length > 0 ? { artifacts: produced.artifacts } : {}),
    ...(produced.leadingAudio?.length ? { leadingAudio: produced.leadingAudio } : {}),
    ...(produced.leadingPhotoSent ? { leadingPhotoSent: true } : {}),
    ...(produced.canvas ? { canvas: produced.canvas } : {}),
    ...(produced.budgetStopped === true && agentId !== undefined ? { continueAgentId: agentId } : {}),
  };
}

/** The text of a reply, whichever shape the runner returned. */
export function replyText(reply: string | RunReply): string {
  return typeof reply === 'string' ? reply : reply.text;
}

/**
 * What the surface asks of the approval machinery. A tap and a list; nothing
 * about state, and nothing it could decide on its own.
 */
export interface ApprovalHooks {
  handleCallback(query: NonNullable<TelegramUpdate['callback_query']>): Promise<void>;
  /** The `/approvals` answer, already rendered. */
  pending(): Promise<string>;
}

export interface TelegramSurfaceOptions {
  onConversationRollover?: import('../surfaces/browser-continuation.js').ConversationRolloverHook;
  /** Authenticated, immediate controls: must not queue behind a long command. */
  hostControl?: (ownerId: string, command: 'status' | 'stop' | 'revoke') => Promise<string>;
  /**
   * `/browser …` — the dashboard's own browser controls, reachable from the
   * phone. The surface routes the word and prints the sentence; what each one
   * does is the host controller's, exactly as it is for the dashboard.
   */
  browserControl?: (command: BrowserCommandWord) => Promise<string>;
  api: TelegramApi;
  pool: Queryable;
  /** Every agent this installation can talk to; the surface only reads it. */
  catalog: AgentCatalog;
  /**
   * The bot's own @username, as `getMe` reports it. Used for one thing: taking
   * Telegram's own mention off the front of a message before the owner's
   * `@handle` is read.
   */
  botUsername?: string;
  /**
   * Where an incoming file is put. Absent: files are declined in one sentence
   * and nothing else about the surface changes.
   */
  artifacts?: ArtifactStore;
  /** Submits one turn and returns the reply text, and what it declared. */
  run(req: RunRequest): Promise<string | RunReply>;
  /**
   * The speech plugin's two tools, called by name as the owner. Absent: a
   * voice note is kept and answered with the sentence that says how to have
   * it heard, and every answer is text.
   */
  speech?: SpeechHooks;
  /** Runs a mission inline for `/recap`. Absent: the command is unavailable. */
  runMission?: RunMission;
  /**
   * The mission `/recap` runs, resolved by the composition root from the
   * installed plugins' suggestions for the `recap` role. Absent: no plugin
   * suggests one, and the command says exactly that.
   */
  recapMissionId?: string;
  /**
   * The approval surface, when this build has the machinery wired up.
   *
   * Structural on purpose: the surface routes a tap and a command to it and
   * knows nothing else. Every authorization decision — is this the owner, is
   * this action still pending — is made inside it, against core.
   */
  approvals?: ApprovalHooks;
  /**
   * The proposal cards' taps. Structural, like `approvals`: the surface routes
   * a `prp:` tap here and every decision is made inside, against core.
   */
  proposals?: { handleCallback(query: NonNullable<TelegramUpdate['callback_query']>): Promise<void> };
  /** `/missions`, already rendered. Absent: the command says where they are instead. */
  missions?: () => Promise<string>;
  /** `/goals`, already rendered. Absent: the command says where they are instead. */
  goals?: () => Promise<string>;
  /**
   * Re-publish this chat's command menu after `/use`, so the menu names the
   * agent now active. Cosmetic: a failure is logged, never surfaced.
   */
  setChatMenu?: (chatId: string, agent: CatalogAgent) => Promise<void>;
  /**
   * `/quiet`, and "the owner said something". Absent: `/quiet` says there is
   * nothing proactive to quieten, and nothing is counted.
   */
  engagement?: EngagementHooks;
  /**
   * Start the run a tapped offer asks for. Absent: an offer button is still
   * claimed and still answered, it simply wakes nothing — the same shape every
   * other optional hook here has.
   *
   * It takes the *stored* offer, never text off the wire: a tap carries an id
   * and nothing else, and the prompt that runs is the one the agent wrote.
   */
  takeOffer?: (offer: Offer) => Promise<string | undefined>;
  log?: (line: string) => void;
  /** Typing indicator cadence; Telegram's own lasts ~5s. */
  typingIntervalMs?: number;
  /** Minimum gap between placeholder edits. Default 1.5s (Telegram rate limits). */
  progressIntervalMs?: number;
  /**
   * The thinking Blob's sticker `file_id` for a chat (`stickers.ts`), sent in
   * place of the text placeholder and deleted once the answer lands. Absent,
   * or undefined for a chat: the text placeholder, as before.
   */
  workingSticker?: (chatId: string) => Promise<string | undefined>;
  /** Pause between the messages of a first-run burst. Default `BURST_GAP_MS`. */
  burstGapMs?: number;
  /** Clock, injected in tests. */
  now?: () => number;
  /** The owner's timezone, for every date this surface renders. */
  timezone?: string;
  /** Minimum gap between two edits of a streamed answer. Default 1.5s. */
  streamIntervalMs?: number;
  /**
   * The dashboard's public origin (`BUDDI_WEB_PUBLIC_ORIGIN`), when one is
   * configured. Absent: the dashboard is on this computer only, and no link
   * a phone could not open is ever sent.
   */
  publicOrigin?: string;
}

/* ------------------------------------------------------------------ *
 * The progress bubble
 * ------------------------------------------------------------------ */

/**
 * Keeps one placeholder message up to date while a run is in flight.
 *
 * Every edit is cosmetic: failures (too old, identical text, rate limit) are
 * logged and dropped, never surfaced to the run. Edits are serialized on one
 * promise chain so they cannot arrive out of order, and `settle()` waits for
 * that chain before the final answer is written.
 */
export class ProgressBubble {
  readonly #labels: string[] = [];
  #silent = false;
  #calls = 0;
  #chain: Promise<void> = Promise.resolve();
  #lastEditAt = 0;
  #lastText: string;

  constructor(
    private readonly api: TelegramApi,
    private readonly chatId: string,
    private readonly messageId: number | undefined,
    private readonly log: (line: string) => void,
    private readonly intervalMs: number,
    private readonly now: () => number,
    placeholder: string = PLACEHOLDER_TEXT,
  ) {
    this.#lastText = placeholder;
  }

  /** Synchronous: the runtime's callback must never wait on Telegram. */
  noteToolCall(name: string): void {
    this.#calls += 1;
    const label = toolLabel(name);
    if (!this.#labels.includes(label)) this.#labels.push(label);
    if (this.messageId === undefined || this.#silent) return;

    const at = this.now();
    if (this.#lastEditAt !== 0 && at - this.#lastEditAt < this.intervalMs) return;
    const text = progressLine(this.#labels);
    if (text === this.#lastText) return;

    this.#lastEditAt = at;
    this.#lastText = text;
    const id = this.messageId;
    this.#chain = this.#chain.then(() =>
      this.api.editMessageText(this.chatId, id, text).catch((err) => {
        this.log(`telegram: progress edit failed: ${message(err)}`);
      }),
    );
  }

  /**
   * How many tool calls this turn made.
   *
   * Read when the turn fails, because it decides whether offering to run it
   * again is honest: work that already happened cannot be un-happened, and a
   * retry would ask for it a second time. See `surfaces/failure.ts`.
   */
  get toolCalls(): number {
    return this.#calls;
  }

  /**
   * Stop editing: the answer is streaming into this message now, and a
   * progress line written over it would take the owner's text away.
   */
  silence(): void {
    this.#silent = true;
  }

  /** Wait for in-flight edits, so the final answer is the last write. */
  settle(): Promise<void> {
    return this.#chain;
  }
}

/* ------------------------------------------------------------------ *
 * Conversation mapping (core.surface_conversations)
 * ------------------------------------------------------------------ */

/*
 * A conversation belongs to a (chat, agent) pair, not to a chat: switching with
 * `/use` resumes that agent's own thread, and `/new` resets only the agent the
 * chat is talking to right now. Two agents never share a history.
 */

export async function getConversationForChat(
  pool: Queryable,
  chatId: string,
  agentId: string,
): Promise<string | undefined> {
  const { rows } = await pool.query(
    `select conversation_id from core.surface_conversations
      where surface = $1 and external_chat_id = $2 and agent_id = $3`,
    [SURFACE, chatId, agentId],
  );
  return rows[0]?.conversation_id ? String(rows[0].conversation_id) : undefined;
}

export async function setConversationForChat(
  pool: Queryable,
  chatId: string,
  agentId: string,
  conversationId: string,
): Promise<void> {
  await pool.query(
    `insert into core.surface_conversations (surface, external_chat_id, agent_id, conversation_id)
     values ($1, $2, $3, $4)
     on conflict (surface, external_chat_id, agent_id) do update
       set conversation_id = excluded.conversation_id, created_at = now()`,
    [SURFACE, chatId, agentId, conversationId],
  );
}

/** The chat's conversation with this agent, created on first contact. */
export async function ensureConversationForChat(
  pool: Queryable,
  chatId: string,
  agentId: string,
): Promise<string> {
  const existing = await getConversationForChat(pool, chatId, agentId);
  if (existing) return existing;
  const id = await createConversation(pool, agentId);
  await setConversationForChat(pool, chatId, agentId, id);
  return id;
}

/**
 * The conversation this chat's next turn with this agent runs in.
 *
 * `ensureConversationForChat` above answers "which conversation is this chat's
 * thread with this agent" and never lets go of it. This asks the second
 * question, the one nobody was asking: *is that thread still live?* The rule is
 * shared with the terminal and the dashboard (`surfaces/conversation-lifetime`)
 * — three hours idle, or a transcript past the size budget — and when it says
 * the thread is over, this repoints the chat's row at a fresh conversation and
 * hands back the line the owner reads above the answer.
 *
 * `/reset` is unchanged and still the explicit way to do this in one word.
 */
export async function conversationForChatTurn(
  pool: Queryable,
  chatId: string,
  agentId: string,
  opts: { now: Date; continuation?: boolean | undefined; log?: ((line: string) => void) | undefined; onConversationRollover?: import('../surfaces/browser-continuation.js').ConversationRolloverHook | undefined; idleMs?: number | undefined },
): Promise<TurnConversation> {
  const current = await getConversationForChat(pool, chatId, agentId);
  return conversationForTurn(pool, {
    ...(current === undefined ? {} : { current }),
    start: (boundary) => startNewConversationForChat(pool, chatId, agentId, boundary
      ? next => opts.onConversationRollover?.(agentId, boundary.previousConversationId, next, boundary.reason) ?? Promise.resolve()
      : undefined),
    now: opts.now,
    ...(opts.continuation === undefined ? {} : { continuation: opts.continuation }),
    ...(opts.log === undefined ? {} : { log: opts.log }),
    ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
  });
}

/** Drop the mapping so the next message to this agent starts fresh. */
export async function startNewConversationForChat(
  pool: Queryable,
  chatId: string,
  agentId: string,
  beforeAdopt?: (conversationId: string) => Promise<void>,
): Promise<string> {
  const id = await createConversation(pool, agentId);
  await beforeAdopt?.(id);
  await setConversationForChat(pool, chatId, agentId, id);
  return id;
}

/**
 * `• ledger — Finance Advisor (active)`, one line per agent.
 *
 * The handle carries no `@`: Telegram turns `@ledger` in bot text into a link
 * to a *Telegram user* that does not exist, and tapping it errors. The `@`
 * spelling survives only where it is an instruction the owner should type.
 */
export function agentsText(
  agents: readonly { id: string; handle: string; name: string }[],
  activeId: string,
): string {
  if (agents.length === 0) return 'No agents are installed.';
  const lines = agents.map(
    (a) => `• ${a.handle} — ${a.name}${a.id === activeId ? ' (active)' : ''}`,
  );
  return [
    'Agents:',
    ...lines,
    '',
    'Tap one to switch. You can also send /use <handle>, or start a message with @handle to ask that one just this once.',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * Switching agent by button
 * ------------------------------------------------------------------ */

/**
 * The prefix every "switch to this agent" callback carries.
 *
 * Approvals own `apr:`; this surface owns `use:`. The two never overlap, and
 * `callbackKind` is the only thing that decides which handler sees a tap.
 */
export const USE_CALLBACK_PREFIX = 'use';

/** Agent ids are catalog directory names: letters, digits, `-`, `_` and `.`. */
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,48}$/;

/** `use:<agentId>`, refused rather than truncated if it cannot fit. */
export function agentCallbackData(agentId: string): string {
  const data = `${USE_CALLBACK_PREFIX}:${agentId}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`agent callback data is too long for Telegram: ${data.length} bytes`);
  }
  return data;
}

/** The agent id in a `use:` callback, or nothing. Strict: a tap binds an id. */
export function parseAgentCallback(data: string | undefined): string | undefined {
  const raw = (data ?? '').trim();
  if (!raw.startsWith(`${USE_CALLBACK_PREFIX}:`)) return undefined;
  const id = raw.slice(USE_CALLBACK_PREFIX.length + 1);
  return AGENT_ID_RE.test(id) ? id : undefined;
}

/* ------------------------------------------------------------------ *
 * Reminders
 * ------------------------------------------------------------------ */

/**
 * The prefix a "cancel this reminder" callback carries.
 *
 * Three owners now: approvals hold `apr:`, agent switching holds `use:`, and
 * reminders hold `rem:`. They never overlap, and `callbackKind` remains the one
 * place that decides which handler sees a tap.
 */
export const REMINDER_CALLBACK_PREFIX = 'rem';

/** `rem:<id>:cancel`, refused rather than truncated if it cannot fit. */
export function reminderCallbackData(reminderId: string): string {
  const data = `${REMINDER_CALLBACK_PREFIX}:${reminderId}:cancel`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`reminder callback data is too long for Telegram: ${data.length} bytes`);
  }
  return data;
}

/**
 * The reminder id in a `rem:` callback, or nothing.
 *
 * Strict on the uuid for the same reason approvals are: the id is the whole
 * binding between a thumb and the row it changes.
 */
export function parseReminderCallback(data: string | undefined): string | undefined {
  const m = /^rem:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):cancel$/i.exec(
    (data ?? '').trim(),
  );
  return m ? (m[1] as string).toLowerCase() : undefined;
}

/** What `/reminders` says when nothing is pending. */
export const NO_REMINDERS_TEXT =
  'Nothing is on the clock. Ask an agent to remind you about something and it will show up here.';

/** `/reminders` — every pending nudge, soonest first, with who set it. */
export function remindersText(
  reminders: readonly Reminder[],
  timezone: string,
  handleFor?: (agentId: string) => string,
): string {
  if (reminders.length === 0) return NO_REMINDERS_TEXT;
  return [
    'On the clock:',
    ...reminders.map((r) => {
      const who = handleFor ? handleFor(r.agentId) : r.agentId;
      return `• ${localDateTimeString(r.dueAt, timezone)} — ${firstLineOf(r.text)}\n  set by ${who}`;
    }),
    '',
    'Tap Cancel under this message to drop one.',
  ].join('\n');
}

function firstLineOf(text: string): string {
  const line = (text.split('\n')[0] ?? '').trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

/** One Cancel button per reminder, in the same order the text lists them. */
export function remindersKeyboard(
  reminders: readonly Reminder[],
  timezone: string,
): InlineKeyboardMarkup {
  return {
    inline_keyboard: reminders.map((r) => [
      {
        text: `✖ Cancel — ${localDateTimeString(r.dueAt, timezone)}`,
        callback_data: reminderCallbackData(r.id),
      },
    ]),
  };
}

/** What a tap answers once the row is gone. */
export const REMINDER_CANCELLED_TEXT = 'Cancelled.';

/** And when it was already fired, cancelled or expired. */
export const REMINDER_GONE_TEXT = 'That reminder is no longer pending.';

/* ------------------------------------------------------------------ *
 * Offered actions
 * ------------------------------------------------------------------ */

/**
 * The prefix an "I'll take that one" callback carries.
 *
 * Four owners: `apr:` approvals, `use:` agent switching, `rem:` reminders and
 * `off:` here. An offer button is the weakest of the four — it authorizes
 * nothing, it only saves the owner typing a sentence — but it is routed and
 * authenticated exactly like the others, because a callback is a callback.
 */
export const OFFER_CALLBACK_PREFIX = 'off';

/** `off:<id>`, refused rather than truncated if it cannot fit. */
export function offerCallbackData(offerId: string): string {
  const data = `${OFFER_CALLBACK_PREFIX}:${offerId}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`offer callback data is too long for Telegram: ${data.length} bytes`);
  }
  return data;
}

/** The offer id in an `off:` callback, or nothing. Strict on the uuid. */
export function parseOfferCallback(data: string | undefined): string | undefined {
  const m = /^off:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
    (data ?? '').trim(),
  );
  return m ? (m[1] as string).toLowerCase() : undefined;
}

/**
 * The keyboard a report's offers become: one button per offer, one per row.
 *
 * One per row because the labels are sentences-in-miniature ("Draft a reply",
 * "Remind me tomorrow") and Telegram shrinks side-by-side buttons until they
 * elide. Three of them is the cap, so the column is never long.
 */
export function offersKeyboard(
  offers: readonly Offer[],
  /** Where the dashboard opens a package's install sheet, when a phone can reach it. */
  installUrl?: (pkg: string) => string | undefined,
): InlineKeyboardMarkup {
  return {
    inline_keyboard: offers.map((offer) => {
      // The front desk's "Add Chef" is a link to the install sheet: adding is
      // the sheet's own approval, so nothing is claimed by the tap.
      const url = offer.handoff?.kind === 'install' ? installUrl?.(offer.handoff.package) : undefined;
      return [url ? { text: offer.label, url } : { text: offer.label, callback_data: offerCallbackData(offer.id) }];
    }),
  };
}

/** The dashboard route that opens a catalogue package with its install sheet. */
export function catalogueInstallUrl(origin: string | undefined, pkg: string): string | undefined {
  if (!origin) return undefined;
  return `${origin.replace(/\/$/, '')}/#/agents/catalogue/${encodeURIComponent(pkg)}?add=1`;
}

/** What a tap on "Add Chef" says when the phone has no dashboard address to open. */
export function installWhereText(title: string): string {
  return `Add ${title} on the dashboard: Agents → Add a teammate → ${title}. It shows what it can reach before anything is added.`;
}

/** What the chat is told when a tap hands the conversation to the maker. */
export function handedOffText(name: string): string {
  return `You are now talking to ${name}. Your request went with you.`;
}

export const QUESTION_CALLBACK_PREFIX = 'q';

export function questionCallbackData(questionId: string, optionIndex: number): string {
  const data = `${QUESTION_CALLBACK_PREFIX}:${questionId}:${optionIndex}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error('question callback data is too long for Telegram');
  }
  return data;
}

export function parseQuestionCallback(data: string | undefined): { id: string; index: number } | undefined {
  const match = /^q:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d)$/i.exec(
    (data ?? '').trim(),
  );
  return match ? { id: (match[1] as string).toLowerCase(), index: Number(match[2]) } : undefined;
}

export function questionKeyboard(question: Question): InlineKeyboardMarkup {
  return {
    inline_keyboard: question.options.map((option, index) => [{
      text: `${option.recommended ? '★ ' : ''}${option.label}`,
      callback_data: questionCallbackData(question.id, index),
    }]),
  };
}

/** What a tap answers once the run is queued. */
export const OFFER_TAKEN_TEXT = 'On it.';

/* ------------------------------------------------------------------ *
 * Continue after a step-budget stop
 * ------------------------------------------------------------------ */

export const CONTINUE_CALLBACK_PREFIX = 'cnt';

/** What a Continue tap sends as the owner: exactly what typing it would. */
export const CONTINUE_TEXT = 'continue';

/** `cnt:<agentId>`, refused rather than truncated if it cannot fit. */
export function continueCallbackData(agentId: string): string {
  const data = `${CONTINUE_CALLBACK_PREFIX}:${agentId}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`continue callback data is too long for Telegram: ${data.length} bytes`);
  }
  return data;
}

/** The agent id in a `cnt:` callback, or nothing. */
export function parseContinueCallback(data: string | undefined): string | undefined {
  const raw = (data ?? '').trim();
  if (!raw.startsWith(`${CONTINUE_CALLBACK_PREFIX}:`)) return undefined;
  const id = raw.slice(CONTINUE_CALLBACK_PREFIX.length + 1);
  return AGENT_ID_RE.test(id) ? id : undefined;
}

/** The one-button keyboard under an answer whose run spent its step budget. */
export function continueKeyboard(agentId: string): InlineKeyboardMarkup {
  return { inline_keyboard: [[{ text: 'Continue', callback_data: continueCallbackData(agentId) }]] };
}

/**
 * Which handler owns a callback payload. One small dispatcher keyed by prefix,
 * so approvals keep owning `apr:` and nothing else has to know about them.
 */
export type CallbackKind = 'agent' | 'reminder' | 'offer' | 'question' | 'proposal' | 'continue' | 'still-useful' | 'approval';

export function callbackKind(data: string | undefined): CallbackKind {
  const raw = (data ?? '').trim();
  if (raw.startsWith(`${USE_CALLBACK_PREFIX}:`)) return 'agent';
  if (raw.startsWith(`${REMINDER_CALLBACK_PREFIX}:`)) return 'reminder';
  if (raw.startsWith(`${OFFER_CALLBACK_PREFIX}:`)) return 'offer';
  if (raw.startsWith(`${QUESTION_CALLBACK_PREFIX}:`)) return 'question';
  if (raw.startsWith(`${PROPOSAL_CALLBACK_PREFIX}:`)) return 'proposal';
  if (raw.startsWith(`${CONTINUE_CALLBACK_PREFIX}:`)) return 'continue';
  if (raw.startsWith(`${STILL_USEFUL_CALLBACK_PREFIX}:`)) return 'still-useful';
  return 'approval';
}

/**
 * One button per agent, one per row: `Switch to Ledger`, and `✓ Ledger
 * (active)` for the one this chat is already talking to. The active button
 * stays tappable — a no-op that says so — because a keyboard that changes
 * shape under a thumb is worse than one that answers.
 */
export function agentsKeyboard(
  agents: readonly { id: string; handle: string; name: string }[],
  activeId: string,
): InlineKeyboardMarkup {
  return {
    inline_keyboard: agents.map((a) => {
      const label = handleLabel(a.handle) || a.name;
      return [
        {
          text: a.id === activeId ? `✓ ${label} (active)` : `Switch to ${label}`,
          callback_data: agentCallbackData(a.id),
        },
      ];
    }),
  };
}

/** What a tap on the agent this chat is already talking to answers. */
export function alreadyActiveText(agentLabel: string): string {
  return `Already talking to ${agentLabel}.`;
}

/** What a successful switch answers on the button. */
export function switchedText(agentLabel: string): string {
  return `Now talking to ${agentLabel}.`;
}

async function appendSurfaceEvent(
  pool: Queryable,
  kind: string,
  payload: unknown,
): Promise<void> {
  await pool.query(
    `insert into core.events (kind, conversation_id, payload)
     values ($1, null, $2::jsonb)`,
    [kind, JSON.stringify(payload ?? null)],
  );
}

/* ------------------------------------------------------------------ *
 * The surface
 * ------------------------------------------------------------------ */

export class TelegramSurface {
  readonly #opts: TelegramSurfaceOptions;
  readonly #log: (line: string) => void;
  /** One promise chain per chat: runs never interleave within a chat. */
  readonly #queues = new Map<string, Promise<void>>();
  /**
   * The run in flight for a chat, and where a second message goes.
   *
   * A chat serializes on `#queues`, so before this a message typed while the
   * agent worked simply waited its turn and then started a run of its own —
   * two runs and two replies for one thought. Now it reaches the run that is
   * already going, which takes it between two tool calls.
   */
  readonly #interjections = new Map<string, InterjectionQueue>();
  /** How many pieces of work this chat still has to get through. */
  readonly #waiting = new Map<string, number>();
  /** Pairing attempt timestamps per user id, for the hourly limit. */
  readonly #pairingAttempts = new Map<string, number[]>();
  /** When each identity's `last_seen_at` was last written. */
  readonly #lastTouch = new Map<string, number>();
  /**
   * Per chat: the one-shot agent that ended its turn asking the owner
   * something, and so owns the owner's next message. In memory on purpose — a
   * restart drops it back to ordinary routing, never to a wrong agent.
   */
  readonly #pending = new PendingQuestions();
  /** The chats whose message in hand is a voice note the owner spoke; read by `#runFor`. */
  readonly #ownerSpoke = new Set<string>();
  /** The Continue buttons already pressed, by `chat:message`, so a second tap runs nothing. */
  readonly #continued = new Set<string>();
  /** The language of the voice note being run now, per chat, by name. */
  readonly #ownerLanguage = new Map<string, string>();
  #offset: number | undefined;
  #running = false;
  #abort: AbortController | undefined;

  constructor(opts: TelegramSurfaceOptions) {
    this.#opts = opts;
    this.#log = opts.log ?? ((line) => console.error(line));
  }

  /** The next update id to ask Telegram for. */
  get offset(): number | undefined {
    return this.#offset;
  }

  set offset(value: number | undefined) {
    this.#offset = value;
  }

  /** Poll until `stop()`. Each batch is persisted before the offset advances. */
  async start(): Promise<void> {
    this.#running = true;
    while (this.#running) {
      this.#abort = new AbortController();
      let updates: TelegramUpdate[];
      try {
        updates = await this.#opts.api.getUpdates(this.#offset, this.#abort.signal);
      } catch (err) {
        if (!this.#running) break;
        this.#log(`telegram: poll failed: ${message(err)}`);
        await sleep(3000);
        continue;
      }
      if (!this.#running) break;
      await this.processUpdates(updates);
    }
    await this.drain();
  }

  /** Stop polling; the in-flight long poll is aborted. */
  stop(): void {
    this.#running = false;
    this.#abort?.abort();
  }

  /** Wait for every queued run to finish (graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.all([...this.#queues.values()]);
  }

  /**
   * Persist, then advance, then dispatch — in that order, per update.
   * A crash after persistence loses the message; a crash before it replays it.
   * That is the offline contract's trade, made explicit.
   */
  async processUpdates(updates: TelegramUpdate[]): Promise<void> {
    for (const update of updates) {
      const updateId = String(update.update_id);
      const fresh = await recordSurfaceUpdate(this.#opts.pool, SURFACE, updateId);
      await setSurfaceCursor(this.#opts.pool, SURFACE, String(update.update_id + 1));
      this.#offset = update.update_id + 1;
      if (!fresh) {
        this.#log(`telegram: update ${updateId} already processed, skipping`);
        continue;
      }
      await this.dispatch(update);
    }
  }

  /** Authenticate and enqueue. Returns once the work is *queued*, not done. */
  async dispatch(update: TelegramUpdate): Promise<void> {
    if (update.message_reaction) {
      await this.#dispatchReaction(update, update.message_reaction);
      return;
    }
    const message = update.message ?? update.edited_message;
    if (!message) {
      const callback = update.callback_query;
      if (!callback) return;
      // Every tap is serialized on the chat's own chain, so a callback cannot
      // interleave with a run in that chat. Which handler sees it is decided by
      // the callback prefix alone: `use:` here, everything else to approvals.
      const callbackChat = callback.message?.chat?.id;
      const chain = callbackChat === undefined ? `cb:${callback.id}` : String(callbackChat);
      const kind = callbackKind(callback.data);
      if (kind === 'agent') {
        this.enqueue(chain, () => this.handleAgentCallback(callback));
        return;
      }
      if (kind === 'reminder') {
        this.enqueue(chain, () => this.handleReminderCallback(callback));
        return;
      }
      if (kind === 'offer') {
        this.enqueue(chain, () => this.handleOfferCallback(callback));
        return;
      }
      if (kind === 'question') {
        this.enqueue(chain, () => this.handleQuestionCallback(callback));
        return;
      }
      if (kind === 'continue') {
        this.enqueue(chain, () => this.handleContinueCallback(callback));
        return;
      }
      if (kind === 'still-useful') {
        this.enqueue(chain, () => this.handleStillUsefulCallback(callback));
        return;
      }
      if (kind === 'proposal') {
        const proposals = this.#opts.proposals;
        if (!proposals) {
          this.#log('telegram: proposal callback ignored (no proposal cards wired)');
          await this.#opts.api.answerCallbackQuery(callback.id).catch(() => {});
          return;
        }
        // Authorization is the proposal handler's, which re-establishes the
        // owner identity from core, as the approval handler does.
        this.enqueue(chain, () => proposals.handleCallback(callback));
        return;
      }
      const approvals = this.#opts.approvals;
      if (!approvals) {
        this.#log('telegram: callback_query ignored (no approval machinery wired)');
        return;
      }
      // Authorization belongs to the approval handler, which re-establishes the
      // owner identity from core.
      this.enqueue(chain, () => approvals.handleCallback(callback));
      return;
    }

    const fromId = message.from?.id;
    const chatId = String(message.chat?.id ?? '');
    if (fromId === undefined || chatId === '') return;
    const userId = String(fromId);

    if (message.chat.type !== 'private') {
      await this.#reject(update, userId, chatId, 'non-private-chat');
      return;
    }
    if (message.from?.is_bot === true) {
      await this.#reject(update, userId, chatId, 'bot-sender');
      return;
    }

    const resolution = await resolveOwnerForSurface(this.#opts.pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      // The one exception to silence: an unpaired user presenting a code. A
      // `chat-mismatch` is never offered this path — that user id is already
      // paired somewhere else, and a code would not be the honest fix.
      const code =
        resolution.reason === 'unpaired' ? parseStartCode(message.text ?? '') : undefined;
      if (code !== undefined) {
        const label = senderLabel(message.from);
        this.enqueue(chatId, () =>
          this.handlePairing(update, userId, chatId, code, label),
        );
        return;
      }
      await this.#reject(update, userId, chatId, resolution.reason);
      return;
    }

    // "This device spoke." Written after the message is accepted, throttled,
    // and never allowed to cost the owner an answer. The name Telegram reports
    // rides along: it fills in a device that paired without one (the startup
    // allowlist pairs by id alone) and never overwrites a stored label.
    await this.#touch(userId, senderLabel(message.from));

    // The screen, from the phone. Owner-only by construction: every path below
    // this point has already resolved a paired owner identity.
    const browserWord = parseBrowserCommand(message.text ?? '');
    if (browserWord !== undefined && this.#opts.browserControl) {
      await this.#opts.api.sendMessage(chatId, browserWord === 'unknown'
        ? BROWSER_COMMAND_HELP
        : await this.#opts.browserControl(browserWord));
      return;
    }

    const hostCommand = /^\/(host|hoststop|hostrevoke)(?:@\w+)?\s*$/i.exec(message.text ?? '');
    if (hostCommand && this.#opts.hostControl) {
      const kind = hostCommand[1]!.toLowerCase();
      const reply = await this.#opts.hostControl(resolution.ownerId, kind === 'host' ? 'status' : kind === 'hoststop' ? 'stop' : 'revoke');
      await this.#opts.api.sendMessage(chatId, reply);
      return;
    }

    // The owner said something. That is the only evidence the arc is being
    // read, so it clears the unanswered counter — before the message is even
    // dispatched, and whatever the message turns out to be.
    await this.#opts.engagement?.noteActivity();

    // A file takes the same authorized path a sentence does — it is queued on
    // this chat's chain, so a document and the message after it cannot race.
    const incoming = extractAttachment(message);
    if (incoming) {
      // A file arrives with its own intent, caption or not. It is never the
      // answer to "what time tonight?", so it ends any pending question. A
      // voice note can be exactly that answer: it is heard, then routed as
      // the words it carries.
      if (incoming.slot !== 'voice' && incoming.slot !== 'audio') this.#pending.clear(chatId);
      const messageId = String(message.message_id);
      this.enqueue(chatId, () =>
        this.handleAttachment(chatId, resolution.ownerId, messageId, incoming),
      );
      return;
    }

    const text = (message.text ?? '').trim();
    if (text === '') {
      this.enqueue(chatId, async () => {
        await this.#opts.api.sendMessage(chatId, 'I can only read text and files for now.');
      });
      return;
    }

    /*
     * The agent is working and the owner has added something. It joins that
     * run rather than queueing behind it: one thought, one answer.
     *
     * Only a plain sentence to whoever is working. A command is its own
     * thing, and `@handle …` is addressed to somebody else — folding either
     * into the run in flight would answer a question nobody asked it.
     *
     * Decided on the *normalised* text, the way `handleText` decides
     * everything else: in a group Telegram writes `@buddi_bot /reset`, and a
     * check against the raw string sees no slash and would push a command
     * into the agent's context as though it were a sentence.
     */
    // The owner's Reply to "What was off?" is the note on their 👎, not a turn.
    const repliedTo = message.reply_to_message?.message_id;
    if (repliedTo !== undefined && update.message) {
      const noted = await takeFeedbackNote(this.#reactionDeps(), chatId, {
        replyTo: repliedTo,
        messageId: message.message_id,
        text,
      }).catch((err) => {
        this.#log(`telegram: chat ${chatId} — feedback note not kept: ${message_(err)}`);
        return false;
      });
      if (noted) return;
    }

    const normalized = stripBotMention(text, this.#opts.botUsername).trim();
    const live = this.#interjections.get(chatId);
    if (
      live
      && (this.#waiting.get(chatId) ?? 0) <= 1
      && !normalized.startsWith('/')
      && parseMention(normalized, this.#opts.botUsername) === undefined
      && live.push({ text: normalized })
    ) {
      this.#log(`telegram: chat ${chatId} added to the run in flight`);
      return;
    }

    this.enqueue(chatId, () => this.handleText(chatId, userId, text));
  }

  #reactionDeps(): ReactionDeps {
    return { pool: this.#opts.pool, api: this.#opts.api, log: this.#log, now: () => this.#now() };
  }

  /** The messages an agent's answer landed in, mapped to the turn, for reactions. */
  async #recordSent(chatId: string, conversationId: string, ids: number[]): Promise<void> {
    await recordSentAnswer({ pool: this.#opts.pool }, chatId, conversationId, ids);
  }

  /**
   * A reaction. Only the paired owner's, in their private chat, counts; anyone
   * else's is dropped as silently as their messages are. Never queued behind a
   * run: it writes a row and, at most, asks one short question.
   */
  async #dispatchReaction(update: TelegramUpdate, reaction: TelegramMessageReaction): Promise<void> {
    const fromId = reaction.user?.id;
    const chatId = String(reaction.chat?.id ?? '');
    if (fromId === undefined || chatId === '') return;
    const userId = String(fromId);
    if (reaction.chat.type !== 'private') {
      await this.#reject(update, userId, chatId, 'non-private-chat');
      return;
    }
    if (reaction.user?.is_bot === true) {
      await this.#reject(update, userId, chatId, 'bot-sender');
      return;
    }
    const resolution = await resolveOwnerForSurface(this.#opts.pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      await this.#reject(update, userId, chatId, resolution.reason);
      return;
    }
    await handleReaction(this.#reactionDeps(), chatId, reaction).catch((err) => {
      this.#log(`telegram: chat ${chatId} — reaction not recorded: ${message_(err)}`);
    });
  }

  /** Never replies. An unknown sender learns nothing from silence. */
  async #reject(
    update: TelegramUpdate,
    userId: string,
    chatId: string,
    reason: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    this.#log(
      `telegram: rejected update ${update.update_id} (${reason}) from user ${userId} in chat ${chatId}`,
    );
    await appendSurfaceEvent(this.#opts.pool, 'surface.rejected', {
      surface: SURFACE,
      reason,
      updateId: String(update.update_id),
      externalUserId: userId,
      externalChatId: chatId,
      ...(detail ?? {}),
    });
  }

  #now(): number {
    return (this.#opts.now ?? (() => Date.now()))();
  }

  /** Five attempts per user id per hour, counted in memory. */
  #allowPairingAttempt(userId: string): boolean {
    const at = this.#now();
    const recent = (this.#pairingAttempts.get(userId) ?? []).filter(
      (t) => at - t < PAIRING_WINDOW_MS,
    );
    if (recent.length >= PAIRING_MAX_ATTEMPTS) {
      this.#pairingAttempts.set(userId, recent);
      return false;
    }
    recent.push(at);
    this.#pairingAttempts.set(userId, recent);
    return true;
  }

  /**
   * `/start <code>` from an unpaired user. Success is the only outcome that
   * says anything at all; every failure is logged and answered with silence.
   */
  async handlePairing(
    update: TelegramUpdate,
    userId: string,
    chatId: string,
    code: string,
    label: string | null,
  ): Promise<void> {
    if (!this.#allowPairingAttempt(userId)) {
      await this.#reject(update, userId, chatId, 'pairing-rate-limited');
      return;
    }

    const result = await consumePairingCode(this.#opts.pool, {
      surface: SURFACE,
      code,
      externalUserId: userId,
      externalChatId: chatId,
      label,
    });
    if (!result.ok) {
      // One event reason for every bad code, with the detail in the payload:
      // the *sender* is told nothing either way.
      await this.#reject(update, userId, chatId, 'bad-pairing-code', {
        pairing: result.reason,
      });
      return;
    }

    this.#log(`telegram: paired user ${userId} in chat ${chatId} by code`);
    this.#lastTouch.set(userId, this.#now());
    const ownerName =
      (await getOwnerDisplayName(this.#opts.pool).catch(() => undefined)) ??
      OWNER_FALLBACK_NAME;
    await this.#opts.api.sendMessage(chatId, pairedText(ownerName));

    // The menu is scoped per chat and this chat had none: publish it now, or
    // the freshly paired device sees a bot with no commands.
    if (this.#opts.setChatMenu) {
      try {
        const agent = await this.activeAgent(chatId);
        await this.#opts.setChatMenu(chatId, agent);
      } catch (err) {
        this.#log(`telegram: menu for newly paired chat ${chatId} failed: ${message(err)}`);
      }
    }
  }

  /** `last_seen_at`, at most once per identity per `TOUCH_INTERVAL_MS`. */
  async #touch(userId: string, label: string | null): Promise<void> {
    const at = this.#now();
    // Presence, unthrottled: the owner is here now, and "now" is what decides
    // whether a notification is shown or sent (docs/notifications.md).
    await presenceTouch(this.#opts.pool, SURFACE, new Date(at)).catch((err: unknown) =>
      this.#log(`telegram: presence failed: ${message(err)}`));
    const last = this.#lastTouch.get(userId);
    if (last !== undefined && at - last < TOUCH_INTERVAL_MS) return;
    this.#lastTouch.set(userId, at);
    try {
      await touchSurfaceIdentity(this.#opts.pool, SURFACE, userId, { label });
    } catch (err) {
      this.#log(`telegram: last-seen for user ${userId} failed: ${message(err)}`);
    }
  }

  /** Serialize per chat. */
  enqueue(chatId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#queues.get(chatId) ?? Promise.resolve();
    // How much this chat still has to get through, the run in flight
    // included. It is what decides whether a new message can join that run:
    // with something already waiting behind it — a switch, a command, a
    // mention — the owner's next sentence belongs after that, not inside the
    // turn it would overtake.
    this.#waiting.set(chatId, (this.#waiting.get(chatId) ?? 0) + 1);
    const next = previous
      .then(work)
      .catch((err) => {
        this.#log(`telegram: chat ${chatId} failed: ${message(err)}`);
      })
      .finally(() => {
        const left = (this.#waiting.get(chatId) ?? 1) - 1;
        if (left <= 0) this.#waiting.delete(chatId);
        else this.#waiting.set(chatId, left);
      });
    this.#queues.set(chatId, next);
    return next;
  }

  /**
   * The agent this chat is talking to. A stored id the catalog no longer knows
   * (an agent file was removed) degrades to the default rather than failing the
   * message — the owner's question still gets answered.
   */
  async activeAgent(chatId: string): Promise<CatalogAgent> {
    const stored = await getActiveAgent(this.#opts.pool, SURFACE, chatId);
    if (stored === null) return this.#opts.catalog.defaultAgent();
    try {
      return this.#opts.catalog.resolve(stored);
    } catch (err) {
      if (!isUnknownAgentError(err)) throw err;
      this.#log(`telegram: chat ${chatId} pinned unknown agent ${stored}, using the default`);
      return this.#opts.catalog.defaultAgent();
    }
  }

  /**
   * The agent that answers for a role, or the typed problem. No fallback to the
   * default agent: a command that needs a capability nobody claims says so.
   */
  #agentForRole(role: string): CatalogAgent | undefined {
    const resolution = this.#opts.catalog.agentForRole(role);
    return resolution.ok ? resolution.agent : undefined;
  }

  /** One accepted owner message: an address, then commands, then a run. */
  async handleText(chatId: string, userId: string, raw: string): Promise<void> {
    // Telegram's own mention is a routing prefix, never part of the question.
    const text = stripBotMention(raw, this.#opts.botUsername).trim();

    // A brand-new installation's first words are the interview, whatever the
    // owner happened to type. Asked before anything else so that `/start` —
    // the message Telegram itself sends when a chat is opened — is the opening
    // of a conversation rather than a help screen.
    if (await this.#maybeFirstRun(chatId, text)) return;

    // `@ledger can I afford it?` — this one message goes to that agent, in that
    // agent's own conversation, and the chat keeps the agent it was talking to.
    const mention = parseMention(text);
    if (mention) {
      const addressed = this.#opts.catalog.byHandle(mention.handle);
      if (!addressed) {
        await this.#opts.api.sendMessage(chatId, unknownHandleText(mention.handle));
        return;
      }
      if (mention.rest === '') {
        await this.#opts.api.sendMessage(chatId, emptyMentionText(addressed.handle));
        return;
      }
      // An explicit address always wins over a pending question, and ends it:
      // the owner has said who they are talking to.
      this.#pending.clear(chatId);
      const active = await this.activeAgent(chatId);
      const { askedOwner } = await this.#runFor(chatId, addressed, mention.rest);
      // The one-shot asked the owner something. It has no claim on the chat —
      // but it does have a claim on the answer, which is the whole point.
      if (askedOwner && addressed.id !== active.id) {
        this.#pending.open(chatId, {
          askedAgentId: addressed.id,
          askedAgentName: addressed.name,
          previousAgentId: active.id,
          previousAgentName: active.name,
          at: this.#now(),
        });
        this.#log(
          `telegram: chat ${chatId} — @${addressed.handle} asked the owner something; the next message is theirs`,
        );
      }
      return;
    }

    // An agent that ended a one-shot turn asking the owner something owns the
    // owner's next message. Decided before commands so that every command —
    // handled here or further down — escapes the capture and ends it by the
    // same rule, rather than by each branch remembering to say so.
    const claimed = this.#pending.claim(chatId, text, this.#now());
    if (claimed.pending) {
      await this.#answerPending(chatId, claimed.pending, text);
      return;
    }
    if (claimed.reason !== 'none') {
      this.#log(
        `telegram: chat ${chatId} — the pending question ended (${claimed.reason}); this message goes to the active agent`,
      );
    }

    const command = text.startsWith('/') ? (text.split(/\s+/)[0] as string).toLowerCase() : '';

    if (command === '/id') {
      await this.#opts.api.sendMessage(
        chatId,
        `Your Telegram user id: ${userId}\nThis chat id: ${chatId}`,
      );
      return;
    }
    if (command === '/start' || command === '/help') {
      await this.#opts.api.sendMessage(chatId, HELP);
      return;
    }
    if (command === '/agents') {
      const active = await this.activeAgent(chatId);
      const agents = this.#opts.catalog.list();
      await this.#opts.api.sendMessage(chatId, agentsText(agents, active.id), {
        replyMarkup: agentsKeyboard(agents, active.id),
      });
      return;
    }
    if (command === '/use') {
      await this.handleUse(chatId, text);
      return;
    }
    if (command === '/whoami') {
      const active = await this.activeAgent(chatId);
      await this.#opts.api.sendMessage(
        chatId,
        `You are talking to ${active.name}. Send /agents to switch.`,
      );
      return;
    }
    // `/new` names a capability, not an agent: whoever claims `maker` is
    // switched to and spoken to on the owner's behalf, so the interview has
    // already started by the time they read the first reply.
    if (command === '/new') {
      await this.handleNewAgent(chatId, text.slice(command.length).trim());
      return;
    }
    if (command === '/reset') {
      const active = await this.activeAgent(chatId);
      await startNewConversationForChat(this.#opts.pool, chatId, active.id);
      await this.#opts.api.sendMessage(
        chatId,
        `New conversation started with ${active.name}.`,
      );
      return;
    }
    if (command === '/recap') {
      await this.handleRecap(chatId);
      return;
    }
    if (command === '/approvals') {
      const approvals = this.#opts.approvals;
      await this.#opts.api.sendMessage(
        chatId,
        approvals ? await approvals.pending() : APPROVALS_UNAVAILABLE_TEXT,
      );
      return;
    }
    if (command === '/reminders') {
      await this.handleReminders(chatId);
      return;
    }
    // Read-only, all three: the phone says where things stand; changing them
    // is the dashboard's.
    if (command === '/missions') {
      const missions = this.#opts.missions;
      await this.#opts.api.sendMessage(chatId, missions ? await missions() : SCHEDULE_UNAVAILABLE_TEXT);
      return;
    }
    if (command === '/goals') {
      const goals = this.#opts.goals;
      await this.#opts.api.sendMessage(chatId, goals ? await goals() : GOALS_UNAVAILABLE_TEXT);
      return;
    }
    if (command === '/where') {
      await this.#opts.api.sendMessage(chatId, whereText(this.#opts.publicOrigin));
      return;
    }
    if (command === '/voice') {
      await this.handleVoice(chatId, text.slice(command.length));
      return;
    }
    if (command === '/focus') {
      await this.handleFocus(chatId, text.slice(command.length));
      return;
    }
    // `/quiet 1w` — the argument is everything after the command word, so
    // `/quiet` alone parses as the default. The surface never reads a duration.
    if (command === '/quiet') {
      const engagement = this.#opts.engagement;
      await this.#opts.api.sendMessage(
        chatId,
        engagement
          ? await engagement.quiet(text.slice(command.length).trim())
          : QUIET_UNAVAILABLE_TEXT,
      );
      return;
    }
    if (command === '/devices') {
      const devices = await listSurfaceIdentitiesDetailed(this.#opts.pool);
      await this.#opts.api.sendMessage(
        chatId,
        devicesText(devices, this.#opts.timezone ?? DEFAULT_TIMEZONE),
      );
      return;
    }
    if (command === '/files') {
      const rows = await listChatAttachments(this.#opts.pool, SURFACE, chatId, FILES_LIMIT);
      await this.#opts.api.sendMessage(
        chatId,
        filesText(rows, this.#opts.timezone ?? DEFAULT_TIMEZONE),
      );
      return;
    }

    // `/status` names a capability, not an agent: whoever claims the `overview`
    // role answers it, in that agent's own conversation, whoever the chat is
    // talking to — and the active agent is left exactly as it was.
    const active = await this.activeAgent(chatId);
    const status = command === '/status';
    let agent = active;
    if (status) {
      const holder = this.#agentForRole(ROLE_OVERVIEW);
      if (!holder) {
        await this.#opts.api.sendMessage(chatId, roleUnavailableText(ROLE_OVERVIEW));
        return;
      }
      agent = holder;
    }
    const prompt = status ? 'Status' : text;
    const note =
      status && agent.id !== active.id
        ? `(${agent.name} answered this one; you are still talking to ${active.name}.)`
        : undefined;

    await this.#runFor(chatId, agent, prompt, { note, carry: !status });
  }

  /**
   * The first conversation this installation ever has, if this is it.
   *
   * Returns whether the message was spent on it. Three things decide:
   *
   *  - onboarding is still `pending` — and the claim is atomic in core, so the
   *    terminal and this surface racing the same minute interview once;
   *  - the message is not a command the owner deliberately typed. `/start` is
   *    the exception, because Telegram sends it *for* them when the chat opens;
   *  - nothing here writes a word of the conversation. The default agent is
   *    run with `FIRST_RUN_SUFFIX` and says whatever its skill tells it to.
   *
   * Every failure degrades to "not a first run": a database that cannot answer
   * must cost the owner a greeting, never their answer.
   */
  async #maybeFirstRun(chatId: string, text: string): Promise<boolean> {
    const command = text.startsWith('/') ? (text.split(/\s+/)[0] as string).toLowerCase() : '';
    if (command !== '' && command !== '/start') return false;
    // `/start <code>` is pairing, and pairing has already happened by the time
    // a message is accepted — but a code in the text is not a hello either.
    if (command === '/start' && parseStartCode(text) !== undefined) return false;

    let claimed = false;
    try {
      const state = await getOnboarding(this.#opts.pool);
      if (state.state !== 'pending') return false;
      claimed = await shouldStartFirstRun(this.#opts.pool, SURFACE);
    } catch (err) {
      this.#log(`telegram: onboarding state unavailable: ${message(err)}`);
      return false;
    }
    if (!claimed) return false;

    // `/start` carries no question; anything else is the owner already talking,
    // and the agent answers *that* while it introduces itself.
    await this.#runFirstRun(chatId, command === '/start' ? 'Hello.' : text);
    return true;
  }

  /**
   * The first-run turn: no progress bubble, and the answer delivered as
   * messages rather than as one block.
   *
   * The bubble is deliberately absent. It exists to say "your question landed
   * and somebody is working on it", which is the right promise for a question
   * the owner asked — but this turn is the machine speaking first, and a
   * placeholder that mutates into a greeting reads like software. A typing
   * indicator and a message arriving reads like a person.
   */
  async #runFirstRun(chatId: string, prompt: string): Promise<void> {
    const agent = this.#opts.catalog.defaultAgent();
    const conversationId = await ensureConversationForChat(this.#opts.pool, chatId, agent.id);
    const stopTyping = this.#startTyping(chatId);
    try {
      // The first-run greeting uses a short plain-text burst.
      const reply = toPlainText(
        replyText(
          await this.#opts.run({
            conversationId,
            chatId,
            agent,
            text: prompt,
            systemSuffix: FIRST_RUN_SUFFIX,
          }),
        ),
      );
      const ids = await this.#sendBurst(chatId, reply);
      // A reaction on the greeting is feedback like any other answer's.
      await this.#recordSent(chatId, conversationId, ids).catch((err) => {
        this.#log(`telegram: first run — its messages were not mapped for reactions: ${message(err)}`);
      });
    } catch (err) {
      // No retry offer here: the first run is the machine speaking first, and
      // a button offering to re-run a greeting the owner never asked for is
      // noise. They say the next thing and the turn happens anyway.
      const outcome = await failedTurnReply(this.#opts.pool, {
        error: err,
        profile: TELEGRAM_SURFACE,
        agentId: agent.id,
        // No `prompt`, so no retry offer — see above. The conversation is still
        // named, because the greeting's dead turn has to be closed like any
        // other: `wanted` needs both, and closing needs only this.
        conversationId,
        now: new Date(this.#now()),
        log: (line) => this.#log(`telegram: first run — ${line}`),
      });
      await appendSurfaceEvent(this.#opts.pool, 'surface.error', {
        surface: SURFACE,
        externalChatId: chatId,
        failureClass: outcome.failureClass,
        message: outcome.detail,
      });
      await this.#opts.api
        .sendMessage(chatId, toPlainText(outcome.rendered.text))
        .catch(() => {});
    } finally {
      stopTyping();
    }
  }

  async #sendBurst(chatId: string, reply: string): Promise<number[]> {
    return sendBurst(this.#opts.api, chatId, reply, this.#opts.burstGapMs ?? BURST_GAP_MS);
  }

  /**
   * The owner's answer to a question a one-shot agent asked.
   *
   * It runs that agent, in that agent's own conversation, with the active agent
   * untouched — the same shape a one-shot mention has, because that is what
   * this is: the second half of one the owner already sent. The note says where
   * the answer went and where the chat is now, in the sentence the surface
   * already uses when somebody other than the active agent speaks.
   */
  async #answerPending(
    chatId: string,
    taken: PendingQuestion,
    text: string,
  ): Promise<void> {
    let asked: CatalogAgent;
    try {
      asked = this.#opts.catalog.resolve(taken.askedAgentId);
    } catch (err) {
      if (!isUnknownAgentError(err)) throw err;
      // The agent was deleted between the question and the answer. Nothing to
      // hand the answer to, so it goes to the active agent as it would have.
      this.#log(`telegram: chat ${chatId} — @${taken.askedAgentName} is gone; the answer goes to the active agent`);
      await this.#runFor(chatId, await this.activeAgent(chatId), text);
      return;
    }

    // The note is written as a function of what the turn did, so the owner is
    // told where the chat is *after* this message rather than before it: "you
    // are back with @postman", or "still waiting on you" when it asked again.
    const { askedOwner } = await this.#runFor(chatId, asked, text, {
      note: (again) =>
        capturedNote(taken, { stillAsking: again && this.#renewable(taken) }),
      // An answer belongs to the turn that asked. A question is at most fifteen
      // minutes old, so the idle rule could never separate them — but the size
      // rule could, and an agent handed "7pm" with no memory of asking "what
      // time?" is the exact failure the pending question exists to prevent.
      continuation: true,
    });
    // A turn that asks again keeps the claim for one more message, up to the
    // cap; anything else hands the chat back.
    this.#pending.settle(chatId, taken, askedOwner, this.#now());
  }

  /** Would another question from this agent still be renewed, or is it spent? */
  #renewable(taken: PendingQuestion): boolean {
    return taken.captures < MAX_CAPTURES;
  }

  /**
   * One turn with one agent: its own conversation for this chat, the progress
   * bubble named after its handle, and the active agent left exactly as it was.
   */
  async #runFor(
    chatId: string,
    agent: CatalogAgent,
    prompt: string,
    opts: {
      /**
       * The line prepended to the answer. A function when what it should say
       * depends on how the turn ended — a pending question that was renewed
       * reads differently from one that was released.
       */
      note?: string | ((askedOwner: boolean) => string) | undefined;
      carry?: boolean;
      /**
       * This message is the second half of a turn that already started — the
       * owner answering a question an agent asked them. It stays in the
       * conversation the question was asked in, whatever the lifetime rule
       * would otherwise say.
       */
      continuation?: boolean | undefined;
    } = {},
  ): Promise<{ askedOwner: boolean }> {
    // A conversation has a lifetime now: a chat that has been silent for hours,
    // or a transcript that has grown past its budget, starts a fresh one here
    // rather than dragging the whole day into every turn.
    const { conversationId, boundary } = await conversationForChatTurn(
      this.#opts.pool,
      chatId,
      agent.id,
      {
        now: new Date(this.#now()),
        ...(opts.continuation === undefined ? {} : { continuation: opts.continuation }),
        log: (line) => this.#log(`telegram: chat ${chatId} — ${line}`),
        onConversationRollover: this.#opts.onConversationRollover,
        idleMs: idleRolloverMs(agent.idleRollover),
      },
    );
    // The thread that question was asked in is over; nothing may still claim
    // the owner's next message on its behalf.
    if (boundary) this.#pending.clear(chatId);

    // "import this statement" three minutes after a PDF means that PDF. The
    // carry is deliberately narrow — a recent file, a sentence that points at
    // one — and a command never carries anything.
    const carried =
      opts.carry === false ? undefined : await this.#carriedAttachment(chatId, prompt);
    const label = handleLabel(agent.handle);

    // Whether this turn ended by asking the owner something. Read out of the
    // run, not out of what the owner is shown: the note is prepended after.
    let askedOwner = false;

    // Read aloud? When the owner spoke and the chat says `spoken`, or always.
    // Only with a speaker to read it; otherwise the agent is not told so.
    const spoken = await this.#willSpeak(chatId);
    const spokenLanguage = this.#ownerLanguage.get(chatId);

    // Where a message typed while this run works arrives. It is registered
    // before the first model call and closed after the last, so the window in
    // which the owner can get a word in is exactly the window in which the
    // agent is working.
    const interjections = new InterjectionQueue();
    this.#interjections.set(chatId, interjections);
    try {
      await this.#withBubble(
        chatId,
        async (progress, stream) => {
          const produced = await this.#opts.run({
            conversationId,
            chatId,
            agent,
            text: prompt,
            interjections,
            ...(carried?.attachments.length ? { attachments: carried.attachments } : {}),
            ...(spoken ? { spoken: true } : {}),
            ...(spokenLanguage ? { spokenLanguage } : {}),
            onToolCall: (name) => progress.noteToolCall(name),
            // A spoken answer is not streamed: it arrives as a voice note with
            // its text underneath, and the progress line holds until then.
            ...(spoken ? {} : { onTextDelta: (delta: string) => stream.push(delta), onTextRetract: () => stream.restart() }),
          });
          const reply = replyText(produced);
          askedOwner = turnAskedOwner(
            typeof produced === 'string' ? undefined : produced.askedOwner,
            reply,
          );
          // Only what this turn itself has to say. A conversation boundary is
          // not announced: the owner did not ask which transcript their answer
          // was composed in, memory carries over regardless, and a size rollover
          // that had work in flight has already written the carry-over note into
          // the new conversation for the agent to read.
          const note = typeof opts.note === 'function' ? opts.note(askedOwner) : opts.note;
          // The offers this turn stored, drawn the way Telegram's own profile
          // says they are drawn — buttons here, words on a surface without any.
          // Nothing offered is the normal case, and then this is the identity.
          return {
            ...renderOffers(
            TELEGRAM_SURFACE,
            note ? `${note}\n\n${reply}` : reply,
            typeof produced === 'string' ? [] : (produced.offers ?? []),
            ),
            ...(typeof produced !== 'string' && produced.question ? { question: produced.question } : {}),
            ...extrasOf(produced, agent.id),
          };
        },
        label,
        carried ? readingText(label) : undefined,
        { agentId: agent.id, conversationId, prompt },
        spoken,
        (ids) => this.#recordSent(chatId, conversationId, ids),
        );
    } finally {
      /*
       * However the turn ended — answered, thrown, cancelled — the window
       * closes with it and what it was holding becomes the next turn.
       *
       * In the `finally`, because the case that matters is the one that does
       * not reach the end of this function: a run that throws had no chance
       * to take the owner's message, and Telegram has no durable copy of it.
       * Promoting it after the `try` would lose exactly the message the owner
       * sent because the agent was taking too long.
       */
      const left = interjections.close();
      if (this.#interjections.get(chatId) === interjections) this.#interjections.delete(chatId);
      const added = left.map((item) => item.text.trim()).filter((line) => line !== '').join('\n\n');
      // Onto the back of the chat's chain, not into this call: it is a turn
      // of its own now, and it takes its place behind anything the owner sent
      // in between rather than jumping the queue from inside the turn before
      // it.
      if (added !== '') this.enqueue(chatId, () => this.#runFor(chatId, agent, added, { carry: false }).then(() => undefined));
    }

    return { askedOwner };
  }

  /**
   * The file a follow-up sentence is about, if there is one.
   *
   * Two conditions, both required: the chat received a file within the last
   * thirty minutes, and this sentence points at a file at all. Neither is
   * certain — but the cost of a wrong carry is one extra attachment on a run
   * the owner was having anyway, and the cost of missing it is re-uploading a
   * bank statement.
   */
  async #carriedAttachment(
    chatId: string,
    text: string,
  ): Promise<{ attachments: RunAttachment[] } | undefined> {
    if (!this.#opts.artifacts) return undefined;
    if (!referencesAttachment(text)) return undefined;

    const last = await getLastAttachment(this.#opts.pool, SURFACE, chatId);
    if (!last || last.mime === undefined) return undefined;
    const age = (this.#opts.now ?? (() => Date.now()))() - last.createdAt.getTime();
    if (!Number.isFinite(age) || age < 0 || age > ATTACHMENT_RECENCY_MS) return undefined;

    return this.#attachmentTurn({
      artifactId: last.artifactId,
      mime: last.mime,
      kind: last.kind ?? 'other',
      filename: last.filename ?? null,
      sizeBytes: last.sizeBytes ?? 0,
    });
  }

  /**
   * How one artifact reaches a run: as a reference with its name and size.
   * The runtime shows the model the bytes when it can look at them, and
   * always names the id so the agent can reach the file through a tool.
   */
  #attachmentTurn(a: {
    artifactId: string;
    mime: string;
    kind: string;
    filename: string | null;
    sizeBytes: number;
  }): { attachments: RunAttachment[] } {
    return {
      attachments: [{
        artifactId: a.artifactId,
        mime: a.mime,
        kind: a.kind,
        filename: a.filename,
        sizeBytes: a.sizeBytes,
      }],
    };
  }

  /**
   * One file from the owner: fetch it, store it, then either answer the caption
   * that came with it or ask what it is for.
   *
   * Nothing about a file is trusted before it is weighed: Telegram's claimed
   * size, `getFile`'s size and the downloaded length are each checked against
   * the same ceiling, because only the last one is a fact.
   */
  async handleAttachment(
    chatId: string,
    ownerId: string,
    messageId: string,
    incoming: IncomingAttachment,
  ): Promise<void> {
    const api = this.#opts.api;
    const store = this.#opts.artifacts;
    if (!store) {
      await api.sendMessage(chatId, FILES_UNAVAILABLE_TEXT);
      return;
    }

    const tooBig = async (bytes: number): Promise<void> => {
      this.#log(`telegram: chat ${chatId} sent ${incoming.filename} at ${formatBytes(bytes)}, over the limit`);
      await api.sendMessage(chatId, oversizeText(incoming.filename, bytes));
    };

    if (incoming.sizeBytes !== undefined && incoming.sizeBytes > MAX_ATTACHMENT_BYTES) {
      await tooBig(incoming.sizeBytes);
      return;
    }

    let row: ArtifactRow;
    try {
      const file = await api.getFile(incoming.fileId);
      const claimed = file.file_size ?? incoming.sizeBytes;
      if (claimed !== undefined && claimed > MAX_ATTACHMENT_BYTES) {
        await tooBig(claimed);
        return;
      }
      if (!file.file_path) throw new Error('getFile returned no file_path');

      const bytes = await api.downloadFile(file.file_path);
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        await tooBig(bytes.length);
        return;
      }

      row = await store.save({
        bytes,
        mime: incoming.mime,
        filename: incoming.filename,
        source: { surface: SURFACE, chatId, messageId },
        ...(incoming.caption ? { caption: incoming.caption } : {}),
        createdBy: ownerId,
      });
    } catch (err) {
      this.#log(`telegram: attachment from chat ${chatId} failed: ${message(err)}`);
      await appendSurfaceEvent(this.#opts.pool, 'surface.error', {
        surface: SURFACE,
        externalChatId: chatId,
        message: message(err),
      });
      await api.sendMessage(chatId, FILE_FAILED_TEXT).catch(() => {});
      return;
    }

    const filename = row.filename ?? incoming.filename;
    await recordChatAttachment(this.#opts.pool, SURFACE, chatId, {
      artifactId: row.id,
      messageId,
      filename,
      kind: row.kind,
      mime: row.mime,
      sizeBytes: row.sizeBytes,
    });

    // A voice note is heard by the speech plugin and run as the owner's
    // words. Without the plugin, or with listening not set
    // up, it is kept and the reply says where to fix that.
    if (row.kind === 'audio') {
      await this.#heard(chatId, row, filename, incoming.caption);
      return;
    }

    const caption = incoming.caption;
    if (!caption) {
      await api.sendMessage(chatId, gotFileText(filename, row.kind, row.sizeBytes));
      return;
    }

    const agent = await this.activeAgent(chatId);
    const conversationId = await ensureConversationForChat(this.#opts.pool, chatId, agent.id);
    const turn = this.#attachmentTurn({
      artifactId: row.id,
      mime: row.mime,
      kind: row.kind,
      filename,
      sizeBytes: row.sizeBytes,
    });

    await this.#withBubble(
      chatId,
      async (progress, stream) =>
        this.#rendered(
          await this.#opts.run({
            conversationId,
            chatId,
            agent,
            text: caption,
            ...(turn.attachments.length ? { attachments: turn.attachments } : {}),
            onToolCall: (name) => progress.noteToolCall(name),
            onTextDelta: (delta) => stream.push(delta),
            onTextRetract: () => stream.restart(),
          }),
        ),
      handleLabel(agent.handle),
      readingText(handleLabel(agent.handle)),
    );
  }

  /** `/use <handle|id>` — switch this chat to another agent, or explain why not. */
  async handleUse(chatId: string, text: string): Promise<void> {
    // `@ledger`, `ledger` and `finance-advisor` all name the same agent; the
    // catalog decides, and the leading `@` is only how the owner types a handle.
    const requested = text.split(/\s+/).slice(1).join(' ').trim();
    if (requested === '') {
      await this.#opts.api.sendMessage(chatId, USE_WITHOUT_ID_TEXT);
      return;
    }

    let agent: CatalogAgent;
    try {
      agent = this.#opts.catalog.resolve(requested);
    } catch (err) {
      if (!isUnknownAgentError(err)) throw err;
      await this.#opts.api.sendMessage(chatId, UNKNOWN_AGENT_TEXT);
      return;
    }

    await setActiveAgent(this.#opts.pool, SURFACE, chatId, agent.id);
    // The menu names the active agent, so it is re-published for this chat.
    await this.#republishMenu(chatId, agent);
    await this.#opts.api.sendMessage(chatId, `You are now talking to ${agent.name}.`);
  }

  /**
   * A tap on an agent button under `/agents`.
   *
   * Same rule as an approval callback: the sender is re-authenticated against
   * core on every tap — a button is not trusted because it sits in a chat that
   * was once paired — and a stranger is answered with a bare, empty callback
   * answer and recorded as `surface.rejected`.
   */
  async handleAgentCallback(query: NonNullable<TelegramUpdate['callback_query']>): Promise<void> {
    const api = this.#opts.api;
    const pool = this.#opts.pool;
    const userId = query.from?.id === undefined ? '' : String(query.from.id);
    const chatId = query.message?.chat?.id === undefined ? '' : String(query.message.chat.id);
    const messageId = query.message?.message_id;

    const agentId = parseAgentCallback(query.data);
    if (agentId === undefined || userId === '' || chatId === '') {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const resolution = await resolveOwnerForSurface(pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      this.#log(
        `telegram: agent callback rejected (${resolution.reason}) from user ${userId} in chat ${chatId}`,
      );
      await appendSurfaceEvent(pool, 'surface.rejected', {
        surface: SURFACE,
        kind: 'callback',
        reason: resolution.reason,
        externalUserId: userId,
        externalChatId: chatId,
        callbackId: query.id,
        agentId,
      });
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    // The callback carries an *id*, so the lookup is exact: a handle never
    // resolves here, and an agent that has since been removed is said plainly.
    const agent = this.#opts.catalog.get(agentId);
    if (!agent) {
      await api.answerCallbackQuery(query.id, UNKNOWN_AGENT_TEXT).catch(() => {});
      return;
    }

    const label = handleLabel(agent.handle) || agent.name;
    const active = await this.activeAgent(chatId);
    if (active.id === agent.id) {
      // Tappable, but nothing moves: no write, no edit, no menu churn.
      await api.answerCallbackQuery(query.id, alreadyActiveText(label)).catch(() => {});
      return;
    }

    await setActiveAgent(pool, SURFACE, chatId, agent.id);
    // Switching agent is the owner saying who they are talking to. Whatever
    // somebody asked them before this does not outrank that.
    this.#pending.clear(chatId);

    // The list the owner is looking at now names a different active agent, so
    // the message it sits under is refreshed. Cosmetic: a failed edit is logged.
    if (messageId !== undefined) {
      const agents = this.#opts.catalog.list();
      try {
        await api.editMessageText(chatId, messageId, agentsText(agents, agent.id), {
          replyMarkup: agentsKeyboard(agents, agent.id),
        });
      } catch (err) {
        this.#log(`telegram: refreshing the agent list failed: ${message(err)}`);
      }
    }

    await api.answerCallbackQuery(query.id, switchedText(label)).catch(() => {});
    await this.#republishMenu(chatId, agent);
  }

  /**
   * `/reminders` — what the agents put on the clock, and one button per row to
   * take it off again.
   *
   * The owner's view of a capability the agents now have: every pending nudge,
   * whoever set it, cancellable without knowing an id.
   */
  async handleReminders(chatId: string): Promise<void> {
    const timezone = this.#opts.timezone ?? DEFAULT_TIMEZONE;
    const reminders = await listReminders(this.#opts.pool, { state: 'pending', limit: 20 });
    const text = remindersText(reminders, timezone, (agentId) => {
      const agent = this.#opts.catalog.get(agentId);
      return agent ? (handleLabel(agent.handle) || agent.name) : agentId;
    });
    await this.#opts.api.sendMessage(
      chatId,
      text,
      reminders.length === 0 ? {} : { replyMarkup: remindersKeyboard(reminders, timezone) },
    );
  }

  /**
   * A tap on a reminder's Cancel button.
   *
   * Same rule as every other callback: the sender is re-authenticated against
   * core on every tap, and a stranger gets an empty answer and a
   * `surface.rejected` row — never a hint that the button did anything.
   */
  async handleReminderCallback(
    query: NonNullable<TelegramUpdate['callback_query']>,
  ): Promise<void> {
    const api = this.#opts.api;
    const pool = this.#opts.pool;
    const userId = query.from?.id === undefined ? '' : String(query.from.id);
    const chatId = query.message?.chat?.id === undefined ? '' : String(query.message.chat.id);
    const messageId = query.message?.message_id;

    const reminderId = parseReminderCallback(query.data);
    if (reminderId === undefined || userId === '' || chatId === '') {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const resolution = await resolveOwnerForSurface(pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      this.#log(
        `telegram: reminder callback rejected (${resolution.reason}) from user ${userId} in chat ${chatId}`,
      );
      await appendSurfaceEvent(pool, 'surface.rejected', {
        surface: SURFACE,
        kind: 'callback',
        reason: resolution.reason,
        externalUserId: userId,
        externalChatId: chatId,
        callbackId: query.id,
        reminderId,
      });
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const cancelled = await cancelReminder(pool, reminderId, 'cancelled by the owner in Telegram');
    await api
      .answerCallbackQuery(query.id, cancelled ? REMINDER_CANCELLED_TEXT : REMINDER_GONE_TEXT)
      .catch(() => {});

    // The list under the thumb is now wrong either way, so it is redrawn from
    // the rows. Cosmetic: a failed edit is logged, never allowed to undo it.
    if (messageId !== undefined) {
      const timezone = this.#opts.timezone ?? DEFAULT_TIMEZONE;
      const remaining = await listReminders(pool, { state: 'pending', limit: 20 });
      try {
        await api.editMessageText(
          chatId,
          messageId,
          remindersText(remaining, timezone, (agentId) => {
            const agent = this.#opts.catalog.get(agentId);
            return agent ? (handleLabel(agent.handle) || agent.name) : agentId;
          }),
          { replyMarkup: remindersKeyboard(remaining, timezone) },
        );
      } catch (err) {
        this.#log(`telegram: refreshing the reminder list failed: ${message(err)}`);
      }
    }
  }

  /**
   * Keep or Stop under "Still useful?". Owner-only, like every callback; the
   * answer is idempotent (`answerStillUseful`), and the message is redrawn from
   * its notification row with the outcome last and no buttons left.
   */
  async handleStillUsefulCallback(
    query: NonNullable<TelegramUpdate['callback_query']>,
  ): Promise<void> {
    const api = this.#opts.api;
    const pool = this.#opts.pool;
    const userId = query.from?.id === undefined ? '' : String(query.from.id);
    const chatId = query.message?.chat?.id === undefined ? '' : String(query.message.chat.id);
    const messageId = query.message?.message_id;

    const parsed = parseStillUsefulCallback(query.data);
    if (parsed === undefined || userId === '' || chatId === '') {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const resolution = await resolveOwnerForSurface(pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      this.#log(
        `telegram: still-useful callback rejected (${resolution.reason}) from user ${userId} in chat ${chatId}`,
      );
      await appendSurfaceEvent(pool, 'surface.rejected', {
        surface: SURFACE,
        kind: 'callback',
        reason: resolution.reason,
        externalUserId: userId,
        externalChatId: chatId,
        callbackId: query.id,
        notificationId: parsed.notificationId,
      });
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const row = await getNotification(pool, parsed.notificationId);
    if (!row || !missionIdOfStillUsefulKey(row.dedupeKey)) {
      await api.answerCallbackQuery(query.id, stillUsefulOutcomeText('gone')).catch(() => {});
      return;
    }
    // The claim is bound to this prompt: a second, opposite or replayed tap reports what was decided.
    const { outcome, missionId } = await answerStillUseful(
      pool as unknown as Pool,
      { notificationId: parsed.notificationId },
      parsed.choice,
      new Date(this.#now()),
    );
    if (outcome === 'kept' || outcome === 'stopped') {
      await appendSurfaceEvent(pool, 'mission.still_useful_answered', {
        surface: SURFACE,
        missionId,
        choice: parsed.choice,
      }).catch(() => {});
    }
    const line = stillUsefulOutcomeText(outcome);
    await api.answerCallbackQuery(query.id, line).catch(() => {});

    if (messageId !== undefined) {
      const body = row.text ? `${row.title}\n\n${row.text}` : row.title;
      try {
        await api.editMessageText(chatId, messageId, `${body}\n\n${line}`, { replyMarkup: { inline_keyboard: [] } });
      } catch (err) {
        this.#log(`telegram: editing the still-useful message failed: ${message(err)}`);
      }
    }
  }

  /** Resolve one exact structured answer. It supplies input; it grants nothing. */
  async handleQuestionCallback(
    query: NonNullable<TelegramUpdate['callback_query']>,
  ): Promise<void> {
    const api = this.#opts.api;
    const userId = query.from?.id === undefined ? '' : String(query.from.id);
    const chatId = query.message?.chat?.id === undefined ? '' : String(query.message.chat.id);
    const parsed = parseQuestionCallback(query.data);
    if (!parsed || !userId || !chatId) {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }
    const owner = await resolveOwnerForSurface(this.#opts.pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!owner.ok) {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }
    const question = await getQuestion(this.#opts.pool, parsed.id);
    const option = question?.options[parsed.index];
    if (!question || !option) {
      await api.answerCallbackQuery(query.id, 'That question is no longer available.').catch(() => {});
      return;
    }
    const settled = await answerQuestion(this.#opts.pool, {
      id: question.id,
      answer: option.label,
      optionId: option.id,
      via: SURFACE,
      now: new Date(this.#now()),
    });
    if (!settled.ok) {
      await api.answerCallbackQuery(query.id, 'That question was already answered.').catch(() => {});
      return;
    }
    await api.answerCallbackQuery(query.id, option.label).catch(() => {});
    if (query.message?.message_id !== undefined) {
      await api.editMessageReplyMarkup(chatId, query.message.message_id, { inline_keyboard: [] }).catch(() => {});
    }
    // A mission run parked on this card (docs/browser.md, "Missions"): the tap wakes it; no chat turn starts.
    const woke = await resumeParkedForQuestion(this.#opts.pool as Pool, settled.question, option.label).catch((err) => {
      this.#log(`telegram: waking the mission parked on question ${question.id} failed: ${message(err)}`);
      return false;
    });
    if (woke) {
      await api.sendMessage(chatId, `${option.label}: it carries on, and tells you when it is done.`).catch(() => {});
      return;
    }
    const agent = this.#opts.catalog.get(question.agentId);
    if (!agent) {
      await api.sendMessage(chatId, 'That agent is no longer installed.');
      return;
    }
    this.#pending.clear(chatId);
    // A sign-in card's Decline: the agent hears it as the card's own outcome, never as a word to act on.
    const prompt = question.request?.kind === 'secret.request' && option.label === DECLINE_LABEL ? outcomeTurnText({ declined: 'cancelled' }) : option.label;
    await this.#runFor(chatId, agent, prompt, { continuation: true });
  }

  /**
   * A tap on Continue under an answer whose run spent its step budget.
   *
   * It is the owner typing "continue" to that agent: the sender is
   * re-authenticated against core like every other callback, a stranger gets
   * an empty answer and a `surface.rejected` row, and the button is cleared
   * before the run so it cannot be pressed twice. The callback names the
   * agent, so the word lands in that agent's conversation for this chat and
   * the run picks up with the whole history.
   */
  async handleContinueCallback(
    query: NonNullable<TelegramUpdate['callback_query']>,
  ): Promise<void> {
    const api = this.#opts.api;
    const pool = this.#opts.pool;
    const userId = query.from?.id === undefined ? '' : String(query.from.id);
    const chatId = query.message?.chat?.id === undefined ? '' : String(query.message.chat.id);
    const messageId = query.message?.message_id;

    const agentId = parseContinueCallback(query.data);
    if (agentId === undefined || userId === '' || chatId === '') {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const resolution = await resolveOwnerForSurface(pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      this.#log(
        `telegram: continue callback rejected (${resolution.reason}) from user ${userId} in chat ${chatId}`,
      );
      await appendSurfaceEvent(pool, 'surface.rejected', {
        surface: SURFACE,
        kind: 'callback',
        reason: resolution.reason,
        externalUserId: userId,
        externalChatId: chatId,
        callbackId: query.id,
        agentId,
      });
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    // Taps are serialized per chat, so a second tap on the same button arrives
    // after the first has run; it finds the key and does nothing.
    const key = messageId === undefined ? undefined : `${chatId}:${messageId}`;
    if (key !== undefined && this.#continued.has(key)) {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }
    if (key !== undefined) this.#continued.add(key);

    const agent = this.#opts.catalog.get(agentId);
    if (!agent) {
      await api.answerCallbackQuery(query.id, UNKNOWN_AGENT_TEXT).catch(() => {});
      return;
    }

    await api.answerCallbackQuery(query.id).catch(() => {});
    if (messageId !== undefined) {
      await api.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }).catch((err) => {
        this.#log(`telegram: clearing the Continue button failed: ${message(err)}`);
      });
    }
    this.#pending.clear(chatId);
    await this.#runFor(chatId, agent, CONTINUE_TEXT);
  }

  /**
   * A tap on an offered action.
   *
   * The whole authorization story is: this is the owner, and the owner chose a
   * sentence the agent had already written. So the tap is authenticated like
   * every other callback, the offer is claimed atomically (a second thumb gets
   * "already on it", never a second run), and what runs is the *stored* prompt
   * — the callback carries an id and nothing else, so nothing off the wire can
   * steer it.
   *
   * It grants nothing. The run it starts has the same tools, the same tiers and
   * the same approval gate the agent always had: if it proposes to send mail,
   * the owner sees the ordinary approval with every recipient and the whole
   * body, exactly as they would have.
   */
  async handleOfferCallback(
    query: NonNullable<TelegramUpdate['callback_query']>,
  ): Promise<void> {
    const api = this.#opts.api;
    const pool = this.#opts.pool;
    const userId = query.from?.id === undefined ? '' : String(query.from.id);
    const chatId = query.message?.chat?.id === undefined ? '' : String(query.message.chat.id);
    const messageId = query.message?.message_id;

    const offerId = parseOfferCallback(query.data);
    if (offerId === undefined || userId === '' || chatId === '') {
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    const resolution = await resolveOwnerForSurface(pool, {
      surface: SURFACE,
      externalUserId: userId,
      externalChatId: chatId,
    });
    if (!resolution.ok) {
      this.#log(
        `telegram: offer callback rejected (${resolution.reason}) from user ${userId} in chat ${chatId}`,
      );
      await appendSurfaceEvent(pool, 'surface.rejected', {
        surface: SURFACE,
        kind: 'callback',
        reason: resolution.reason,
        externalUserId: userId,
        externalChatId: chatId,
        callbackId: query.id,
        offerId,
      });
      await api.answerCallbackQuery(query.id).catch(() => {});
      return;
    }

    // "Add Chef" without a dashboard address the phone can open: say where, claim nothing.
    const peek = await getOffer(pool, offerId).catch(() => null);
    if (peek?.handoff?.kind === 'install') {
      await api.answerCallbackQuery(query.id).catch(() => {});
      await api.sendMessage(chatId, installWhereText(peek.handoff.title)).catch((err) => {
        this.#log(`telegram: saying where to add ${peek.handoff?.kind === 'install' ? peek.handoff.package : ''} failed: ${message(err)}`);
      });
      return;
    }

    const taken = await takeOffer(pool, { id: offerId, via: SURFACE, now: new Date(this.#now()) });
    if (!taken.ok) {
      await api.answerCallbackQuery(query.id, taken.message).catch(() => {});
      if (taken.reason === 'lapsed' || taken.reason === 'dismissed') {
        await api.sendMessage(chatId, taken.message).catch((err) => {
          this.#log(`telegram: durable refusal for offer ${offerId} failed: ${message(err)}`);
        });
      }
      return;
    }

    /*
     * "Continue with Agent Father": the owner's tap switches this chat to the
     * maker and sends the request as their turn — the front desk only wrote
     * the button. Exactly what `/use @father` and then typing it would do.
     */
    if (taken.offer.handoff?.kind === 'maker') {
      const maker = this.#opts.catalog.get(taken.offer.handoff.agentId);
      if (!maker) {
        await api.answerCallbackQuery(query.id, UNKNOWN_AGENT_TEXT).catch(() => {});
        return;
      }
      await api.answerCallbackQuery(query.id).catch(() => {});
      if (messageId !== undefined) {
        await api.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] }).catch((err) => {
          this.#log(`telegram: clearing the handoff button failed: ${message(err)}`);
        });
      }
      await setActiveAgent(pool, SURFACE, chatId, maker.id);
      await this.#republishMenu(chatId, maker);
      await api.sendMessage(chatId, handedOffText(maker.name)).catch(() => {});
      this.#pending.clear(chatId);
      await this.#runFor(chatId, maker, taken.offer.prompt);
      return;
    }

    let jobId: string | undefined;
    try {
      jobId = await this.#opts.takeOffer?.(taken.offer);
    } catch (err) {
      this.#log(`telegram: starting the run for offer ${offerId} failed: ${message(err)}`);
    }
    if (jobId !== undefined) {
      await recordOfferJob(pool, taken.offer.id, jobId).catch(() => {});
    }

    await api.answerCallbackQuery(query.id, OFFER_TAKEN_TEXT).catch(() => {});

    // The keyboard goes away: an offer is claimed once, and a button still
    // sitting there says otherwise. Cosmetic, so a failed edit is only logged.
    if (messageId !== undefined) {
      try {
        await api.editMessageReplyMarkup(chatId, messageId, { inline_keyboard: [] });
      } catch (err) {
        this.#log(`telegram: clearing the offer keyboard failed: ${message(err)}`);
      }
      try {
        await api.sendMessage(chatId, `${OFFER_TAKEN_TEXT} ${taken.offer.label}.`);
      } catch (err) {
        this.#log(`telegram: acknowledging offer ${offerId} failed: ${message(err)}`);
      }
    }
  }

  /** The chat menu names the active agent. Cosmetic: a failure is logged. */
  async #republishMenu(chatId: string, agent: CatalogAgent): Promise<void> {
    if (!this.#opts.setChatMenu) return;
    await this.#opts.setChatMenu(chatId, agent).catch((err) => {
      this.#log(`telegram: menu refresh for chat ${chatId} failed: ${message(err)}`);
    });
  }

  /**
   * `/new` — switch this chat to whoever makes agents, and open the interview.
   *
   * Two halves, both deliberate. The switch is real: making an agent is a
   * conversation, not a one-shot, so the chat stays with the maker afterwards
   * rather than bouncing back mid-interview the way `/status` does. And the
   * opening line is sent *as the owner*, because the owner already said what
   * they wanted by typing the command — `/new something that watches my GitHub
   * issues` is that sentence, and a bare `/new` is the plain one.
   */
  async handleNewAgent(chatId: string, arg: string): Promise<void> {
    const maker = this.#agentForRole(ROLE_MAKER);
    if (!maker) {
      await this.#opts.api.sendMessage(chatId, NO_MAKER_TEXT);
      return;
    }
    const active = await this.activeAgent(chatId);
    if (maker.id !== active.id) {
      await setActiveAgent(this.#opts.pool, SURFACE, chatId, maker.id);
      await this.#republishMenu(chatId, maker);
    }
    // No carry: a file sent ten minutes ago has nothing to do with this.
    await this.#runFor(chatId, maker, newAgentOpening(arg), { carry: false });
  }

  /**
   * `/recap` — the recap mission, run now, through the same executor the
   * scheduler uses. The answer lands in this chat's progress bubble.
   *
   * Which mission that is comes from the installed plugins (the suggestion for
   * the `recap` role); who speaks it comes from the catalog. Neither is named
   * here, and an installation providing neither is told so plainly.
   */
  async handleRecap(chatId: string): Promise<void> {
    const speaker = this.#agentForRole(ROLE_RECAP);
    if (!speaker) {
      await this.#opts.api.sendMessage(chatId, roleUnavailableText(ROLE_RECAP));
      return;
    }
    const missionId = this.#opts.recapMissionId;
    if (missionId === undefined) {
      await this.#opts.api.sendMessage(chatId, NO_RECAP_MISSION_TEXT);
      return;
    }
    const runMission = this.#opts.runMission;
    if (!runMission) {
      await this.#opts.api.sendMessage(chatId, RECAP_UNAVAILABLE_TEXT);
      return;
    }
    let ranIn: string | undefined;
    await this.#withBubble(
      chatId,
      async (progress) => {
        const outcome = await runMission(missionId, chatId, (name) =>
          progress.noteToolCall(name),
        );
        if (outcome.ok) ranIn = outcome.conversationId;
        return outcome.ok ? outcome.text : RECAP_NOT_REGISTERED_TEXT;
      },
      handleLabel(speaker.handle),
      undefined,
      undefined,
      false,
      // A reaction on the recap is feedback on the run that wrote it.
      async (ids) => { if (ranIn) await this.#recordSent(chatId, ranIn, ids); },
    );
  }

  /**
   * The one shared shape of a long operation: typing indicator, a placeholder
   * posted before the provider is called, a progress line kept alive while it
   * runs, and the same bubble becoming the answer.
   */
  async #withBubble(
    chatId: string,
    produce: (progress: ProgressBubble, stream: StreamedAnswer) => Promise<string | RenderedTurn>,
    agentName?: string,
    placeholderOverride?: string,
    /**
     * What a failed turn would need to offer to run itself again: whose turn
     * it was, where, and the owner's own words. Absent for a turn that has no
     * single message behind it — a `/recap` is the mission's, not the owner's,
     * and "try again" there would re-run something they never typed.
     */
    retry?: { agentId: string; conversationId: string; prompt: string },
    /** Send the answer as a voice note, with its text as the caption. */
    speak = false,
    /**
     * Told the ids of the messages the answer landed in, once it has. A
     * failure here is logged, never the owner's problem.
     */
    onLanded?: (ids: number[]) => Promise<void>,
  ): Promise<void> {
    const stopTyping = this.#startTyping(chatId);
    const placeholder = placeholderOverride ?? placeholderText(agentName);
    // The thinking Blob first, when this bot has its sticker: it cannot become
    // the answer, so the answer lands as a new message and the sticker goes.
    // A named placeholder (`placeholderOverride`) says something the Blob
    // cannot, and stays text.
    const stickerId = placeholderOverride === undefined ? await this.#sendWorkingSticker(chatId) : undefined;
    let stickerDropped = false;
    const dropSticker = async (): Promise<void> => {
      if (stickerId === undefined || stickerDropped) return;
      stickerDropped = true;
      await this.#opts.api.deleteMessage(chatId, stickerId).catch((err) => {
        this.#log(`telegram: the working sticker could not be deleted: ${message(err)}`);
      });
    };
    // Otherwise an explicit bubble, posted before the provider is called: the
    // owner sees that the question landed, and the same bubble becomes the answer.
    const placeholderId = stickerId !== undefined ? undefined : await this.#opts.api
      .sendMessage(chatId, placeholder)
      .catch((err) => {
        this.#log(`telegram: placeholder failed: ${message(err)}`);
        return undefined;
      });

    const progress = new ProgressBubble(
      this.#opts.api,
      chatId,
      placeholderId,
      this.#log,
      this.#opts.progressIntervalMs ?? PROGRESS_EDIT_INTERVAL_MS,
      this.#opts.now ?? (() => Date.now()),
      placeholder,
    );
    // The answer, streamed into the same bubble while the model speaks. The
    // first chunk silences the progress line; the final write is the answer.
    const outbound = { api: this.#opts.api, log: this.#log };
    const stream = new StreamedAnswer(outbound, chatId, placeholderId, {
      now: this.#opts.now ?? (() => Date.now()),
      ...(this.#opts.streamIntervalMs === undefined ? {} : { intervalMs: this.#opts.streamIntervalMs }),
      // Typing is already on, from `#startTyping`.
      typing: false,
      takeOver: async () => {
        progress.silence();
        await progress.settle();
      },
      landed: dropSticker,
    });

    try {
      // Keep the original Markdown for display; plain text is for speech only.
      const produced = await produce(progress, stream);
      const drawn: RenderedTurn = typeof produced === 'string' ? { text: produced, controls: [] } : produced;
      const reply = toPlainText(drawn.text);
      await progress.settle();
      const offered = drawn.question && drawn.question.options.length > 0
        ? questionKeyboard(drawn.question)
        : drawn.controls.length === 0 ? undefined : offersKeyboard(drawn.controls, (pkg) => catalogueInstallUrl(this.#opts.publicOrigin, pkg));
      // A run that spent its step budget ends on a Continue button, under
      // whatever else the answer offers.
      const keyboard = drawn.continueAgentId === undefined
        ? offered
        : { inline_keyboard: [...(offered?.inline_keyboard ?? []), ...continueKeyboard(drawn.continueAgentId).inline_keyboard] };
      // Buttons need a text message to sit under: an answer that carries any
      // stays text, as cards and questions do.
      const audioFirst = Boolean(drawn.leadingAudio?.length);
      if (audioFirst) await sendRunExtras({ ...outbound, ...(this.#opts.artifacts ? { artifacts: this.#opts.artifacts } : {}) }, chatId, { artifacts: drawn.leadingAudio! });
      const voice = !audioFirst && !drawn.leadingPhotoSent && speak && keyboard === undefined ? await this.#speakAnswer(chatId, placeholderId, reply, progress) : { sent: false };
      const landed = voice.sent ? (voice.landed ?? []) : await stream.finish(reply, keyboard, audioFirst || drawn.leadingPhotoSent === true, markdownToTelegramHtml(drawn.text.trim() || '(no reply)'));
      if (onLanded && landed.length > 0) {
        await onLanded(landed).catch((err) => this.#log(`telegram: chat ${chatId} — the sent answer was not mapped for reactions: ${message(err)}`));
      }
      if (voice.note) await this.#opts.api.sendMessage(chatId, voice.note).catch(() => {});
      // Then what else the turn made: the view it drew, the files it saved.
      if (drawn.artifacts || drawn.canvas) {
        await sendRunExtras(
          {
            ...outbound,
            ...(this.#opts.artifacts ? { artifacts: this.#opts.artifacts } : {}),
            ...(this.#opts.publicOrigin ? { publicOrigin: this.#opts.publicOrigin } : {}),
          },
          chatId,
          {
            ...(drawn.artifacts ? { artifacts: drawn.artifacts } : {}),
            ...(drawn.canvas ? { canvas: drawn.canvas } : {}),
          },
        );
      }
    } catch (err) {
      // The raw error goes to the log with its whole cause chain; what reaches
      // the chat is written for a person, and carries the retry when offering
      // one is honest. Both decisions live in `failedTurnReply`.
      const outcome = await failedTurnReply(this.#opts.pool, {
        error: err,
        profile: TELEGRAM_SURFACE,
        agentId: retry?.agentId ?? '',
        ...(agentName === undefined ? {} : { agentName }),
        ...(retry ? { conversationId: retry.conversationId, prompt: retry.prompt } : {}),
        toolsCalled: progress.toolCalls,
        now: new Date(this.#now()),
        log: (line) => this.#log(`telegram: ${line}`),
      });
      await appendSurfaceEvent(this.#opts.pool, 'surface.error', {
        surface: SURFACE,
        externalChatId: chatId,
        failureClass: outcome.failureClass,
        message: outcome.detail,
      });
      await progress.settle();
      await stream.finish(
        toPlainText(outcome.rendered.text),
        outcome.rendered.controls.length === 0
          ? undefined
          : offersKeyboard(outcome.rendered.controls),
      ).catch(() => {});
    } finally {
      stopTyping();
      // Whatever the turn ended as — a voice note, a failure — the Blob goes.
      await dropSticker();
    }
  }

  /** The working sticker, sent; its message id, or undefined for the text placeholder. */
  async #sendWorkingSticker(chatId: string): Promise<number | undefined> {
    const resolve = this.#opts.workingSticker;
    if (!resolve) return undefined;
    try {
      const fileId = await resolve(chatId);
      if (!fileId) return undefined;
      return await this.#opts.api.sendSticker(chatId, fileId);
    } catch (err) {
      this.#log(`telegram: the working sticker failed, sending text: ${message(err)}`);
      return undefined;
    }
  }

  /* ---------------------------------------------------------------- *
   * Voice
   * ---------------------------------------------------------------- */

  /**
   * `/voice` alone shows the chat's choice; `/voice spoken|always|off` sets
   * when, `/voice voice|both|text` what. Written to the chat's row and to the
   * speech plugin's copy, so Settings → Speech shows the same.
   */
  /** `/focus`: alone, what is on and the words it takes; with words, switch it (telegram/focus.ts). */
  async handleFocus(chatId: string, arg: string): Promise<void> {
    const api = this.#opts.api;
    const timezone = this.#opts.timezone ?? DEFAULT_TIMEZONE;
    const deps = { timezone };
    const parsed = parseFocusArg(arg);
    if (!parsed) {
      await api.sendMessage(chatId, FOCUS_USAGE_TEXT);
      return;
    }
    if (parsed.kind === 'status') {
      await api.sendMessage(chatId, focusStatusText(await readFocusState(this.#opts.pool, deps), timezone));
      return;
    }
    const focus = await setFocus(this.#opts.pool, deps, { mode: parsed.mode, duration: parsed.duration, by: 'telegram' });
    await api.sendMessage(chatId, focusSetText(focus, timezone));
  }

  async handleVoice(chatId: string, arg: string): Promise<void> {
    const api = this.#opts.api;
    const current = await this.#chatVoice(chatId);
    if (arg.trim() === '') {
      await api.sendMessage(chatId, voiceStatusText(current));
      return;
    }
    const next = applyVoiceArg(current, arg);
    if (!next) {
      await api.sendMessage(chatId, VOICE_USAGE_TEXT);
      return;
    }
    await setChatVoice(this.#opts.pool, SURFACE, chatId, next);
    await this.#opts.speech?.saveVoicePrefs?.(next).catch(() => false);
    await api.sendMessage(chatId, voiceSetText(next));
  }

  /** The chat's two choices: the speech plugin's copy where it has one, else the chat's row. */
  async #chatVoice(chatId: string): Promise<ChatVoice> {
    const row = await getChatVoice(this.#opts.pool, SURFACE, chatId);
    const prefs: Partial<ChatVoice> = (await this.#opts.speech?.voicePrefs?.().catch(() => ({}))) ?? {};
    return { when: prefs.when ?? row.when, form: prefs.form ?? row.form };
  }

  /** Will this chat's next answer be read aloud? */
  async #willSpeak(chatId: string): Promise<boolean> {
    const speech = this.#opts.speech;
    if (!speech || !this.#opts.artifacts || !speech.canSpeak()) return false;
    try {
      return answerSpoken((await this.#chatVoice(chatId)).when, this.#ownerSpoke.has(chatId));
    } catch (err) {
      this.#log(`telegram: chat ${chatId} — the voice setting could not be read: ${message(err)}`);
      return false;
    }
  }

  /**
   * A voice note, saved: transcribe it and run it as the owner's words (a
   * caption follows the transcript). Nothing is echoed back: the transcript is
   * the owner's message in the conversation, where the dashboard shows it.
   * Refused or failed: one sentence, and the file stays saved.
   */
  async #heard(chatId: string, row: ArtifactRow, filename: string, caption: string | undefined): Promise<void> {
    const api = this.#opts.api;
    const speech = this.#opts.speech;
    if (!speech) {
      await api.sendMessage(chatId, `${gotAudioText(filename, row.sizeBytes)} ${INSTALL_SPEECH_TEXT}`);
      return;
    }
    const stopTyping = this.#startTyping(chatId);
    let heard: Awaited<ReturnType<SpeechHooks['transcribe']>>;
    try {
      heard = await speech.transcribe(row.id);
    } catch (err) {
      heard = { ok: false, reason: 'failed', message: message(err) };
    } finally {
      stopTyping();
    }
    if (!heard.ok) {
      if (heard.reason === 'failed') this.#log(`telegram: chat ${chatId} — transcription failed: ${heard.message}`);
      const text = heard.reason === 'missing'
        ? `${gotAudioText(filename, row.sizeBytes)} ${INSTALL_SPEECH_TEXT}`
        : heard.reason === 'unconfigured'
          ? `${gotAudioText(filename, row.sizeBytes)} ${SET_UP_LISTENING_TEXT}`
          : notHeardText(heard.message);
      await api.sendMessage(chatId, text);
      return;
    }
    if (heard.text === '') {
      await api.sendMessage(chatId, NO_WORDS_TEXT);
      return;
    }
    this.#ownerSpoke.add(chatId);
    const language = languageName(heard.language);
    if (language) this.#ownerLanguage.set(chatId, language);
    try {
      await this.handleText(chatId, '', voiceTurnText(heard.text, caption));
    } finally {
      this.#ownerSpoke.delete(chatId);
      this.#ownerLanguage.delete(chatId);
    }
  }

  /**
   * The answer as a voice note, in place of the placeholder: alone (`/voice
   * voice`), or with its text as the caption, or right after it past
   * Telegram's 1,024 characters (`/voice both`). Not
   * sent: the caller lands the text as usual, and `note` is the once-a-day
   * line saying why, when there is one to say.
   */
  async #speakAnswer(chatId: string, placeholderId: number | undefined, reply: string, progress: ProgressBubble): Promise<{ sent: boolean; note?: string; landed?: number[] }> {
    const api = this.#opts.api;
    const speech = this.#opts.speech;
    const store = this.#opts.artifacts;
    // A long answer is not read aloud, and nothing is said about it.
    if (!speech || !store || reply.trim() === '' || reply.length > MAX_SPOKEN_CHARS) return { sent: false };
    const fallback = async (reason: SpeechFailure, detail: string): Promise<{ sent: false; note?: string }> => {
      this.#log(`telegram: chat ${chatId} — the answer went as text (${reason}): ${detail}`);
      const note = await this.#textInsteadNote(chatId, reason);
      return note ? { sent: false, note } : { sent: false };
    };
    api.sendChatAction(chatId, 'record_voice').catch(() => {});
    const form = (await this.#chatVoice(chatId).catch(() => undefined))?.form ?? 'voice';
    let said: Awaited<ReturnType<SpeechHooks['say']>>;
    try {
      said = await speech.say(reply, this.#handleNames());
    } catch (err) {
      said = { ok: false, reason: 'failed', message: message(err) };
    }
    if (!said.ok) return fallback(said.reason, said.message);
    const loaded = await store.load(said.artifactId).catch(() => null);
    if (!loaded) return fallback('failed', `the voice ${said.artifactId} could not be read back`);
    const withText = form === 'both';
    const long = reply.length > MAX_VOICE_CAPTION_CHARS;
    progress.silence();
    let voiceId: number | undefined;
    try {
      voiceId = await api.sendVoice(chatId, Buffer.from(loaded.data, 'base64'), {
        contentType: loaded.mime,
        filename: loaded.mime === 'audio/mpeg' ? 'voice.mp3' : 'voice.ogg',
        ...(withText && !long ? { caption: reply } : {}),
      });
    } catch (err) {
      return fallback('failed', message(err));
    }
    const textId = withText && long ? await api.sendMessage(chatId, reply) : undefined;
    if (placeholderId !== undefined) await api.deleteMessage(chatId, placeholderId).catch(() => {});
    return { sent: true, landed: [voiceId, textId].filter((id): id is number => typeof id === 'number') };
  }

  /** Every agent's handle and name, so a spoken `@ledger` is read as its name. */
  #handleNames(): Record<string, string> {
    const names: Record<string, string> = {};
    try {
      for (const agent of this.#opts.catalog.list()) if (agent.handle && agent.name) names[agent.handle] = agent.name;
    } catch {
      // No names: handles are read as bare words.
    }
    return names;
  }

  /** Today's "why this came as text" line for this chat, or nothing when it was said today. */
  async #textInsteadNote(chatId: string, reason: SpeechFailure): Promise<string | undefined> {
    try {
      const claimed = await claimTextInsteadNote(
        this.#opts.pool, SURFACE, chatId, new Date(this.#now()), this.#opts.timezone ?? DEFAULT_TIMEZONE,
      );
      return claimed ? textInsteadText(reason) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * One turn's reply, with whatever it offered already drawn into the shape
   * this surface sends: the text, and the controls if there are any.
   *
   * It never asks "am I Telegram?" — `renderOffers` reads the declared profile,
   * which is the one place that fact lives.
   */
  #rendered(produced: string | RunReply): RenderedTurn {
    return {
      ...renderOffers(
      TELEGRAM_SURFACE,
      replyText(produced),
      typeof produced === 'string' ? [] : (produced.offers ?? []),
      ),
      ...(typeof produced !== 'string' && produced.question ? { question: produced.question } : {}),
      ...extrasOf(produced),
    };
  }

  #startTyping(chatId: string): () => void {
    const send = (): void => {
      this.#opts.api.sendChatAction(chatId).catch(() => {});
    };
    send();
    const timer = setInterval(send, this.#opts.typingIntervalMs ?? 5000);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/** `message`, under a name a local `message` (the Telegram message) cannot shadow. */
function message_(err: unknown): string {
  return message(err);
}
